package controller

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"reflect"
	"strings"
	"time"

	bayou "bayoudb/operator/api/v1alpha1"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
)

const fieldOwner = "bayoudb-operator"

type BayouClusterReconciler struct {
	client.Client
	// APIReader avoids stale cache decisions around quiescence and resource ownership.
	APIReader client.Reader
	Scheme    *runtime.Scheme
}

func (r *BayouClusterReconciler) reader() client.Reader {
	if r.APIReader != nil {
		return r.APIReader
	}
	return r.Client
}

func (r *BayouClusterReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	c := &bayou.BayouCluster{}
	if err := r.Get(ctx, req.NamespacedName, c); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !c.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, nil
	}
	result, err := r.reconcile(ctx, c)
	if err != nil {
		// API errors and driver output can contain submitted data. Status stays bounded.
		if statusErr := r.setStatus(ctx, c, "ReconcileFailed", "Resource reconciliation failed; inspect operator logs", false); statusErr != nil {
			return ctrl.Result{}, statusErr
		}
	}
	return result, err
}

func (r *BayouClusterReconciler) reconcile(ctx context.Context, c *bayou.BayouCluster) (ctrl.Result, error) {
	waiting := func(phase, message string) (ctrl.Result, error) {
		return ctrl.Result{RequeueAfter: 10 * time.Second}, r.setStatus(ctx, c, phase, message, false)
	}
	if err := validate(c); err != nil {
		return waiting("InvalidConfiguration", err.Error())
	}
	credentials, err := r.credentials(ctx, c)
	if err != nil {
		return waiting("SecretsNotReady", err.Error())
	}
	var pg, ch, ca *corev1.Secret
	if c.Spec.IngressCASecret != "" {
		ca, err = r.readSecret(ctx, c, c.Spec.IngressCASecret, []string{"ca.crt"})
		if err != nil {
			return waiting("SecretsNotReady", err.Error())
		}
	}
	if c.Spec.Postgres.Mode == "External" {
		pg, err = r.readSecret(ctx, c, c.Spec.Postgres.ExternalSecret, []string{"DATABASE_URL"})
		if err != nil {
			return waiting("SecretsNotReady", err.Error())
		}
	}
	if c.Spec.ClickHouse.Mode == "External" {
		ch, err = r.readSecret(ctx, c, c.Spec.ClickHouse.ExternalSecret, []string{"CLICKHOUSE_URL", "CLICKHOUSE_DB", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"})
		if err != nil {
			return waiting("SecretsNotReady", err.Error())
		}
	}
	for _, obj := range staticResources(c) {
		if err := r.apply(ctx, c, obj); err != nil {
			return ctrl.Result{}, err
		}
	}
	if c.Spec.Ingress == nil {
		if err := r.deleteOwned(ctx, c, &networkingv1.Ingress{ObjectMeta: metav1.ObjectMeta{Name: c.Name + "-public", Namespace: c.Namespace}}); err != nil {
			return ctrl.Result{}, err
		}
	}

	job := &batchv1.Job{}
	jobName := migrationName(c)
	err = r.reader().Get(ctx, types.NamespacedName{Name: jobName, Namespace: c.Namespace}, job)
	if err != nil && !apierrors.IsNotFound(err) {
		return ctrl.Result{}, err
	}
	exists := err == nil
	if exists && !metav1.IsControlledBy(job, c) {
		return ctrl.Result{}, errors.New("migration Job is not owned by this BayouCluster")
	}
	completed := exists && jobCondition(job, batchv1.JobComplete)
	var blockingMigration string
	if completed {
		// Rolling back can select a completed receipt while a newer migration
		// is still running. A receipt does not release that migration's gate.
		blockingMigration, err = r.blockingMigration(ctx, c, jobName, true)
		if err != nil {
			return ctrl.Result{}, err
		}
	}
	digest := checksum(credentials, pg, ch, ca)
	if !completed || blockingMigration != "" {
		// An offline migration must never overlap ingestion or another initialization Job.
		for _, component := range []string{"web", "engine"} {
			if err := r.deleteOwned(ctx, c, &autoscalingv2.HorizontalPodAutoscaler{ObjectMeta: metav1.ObjectMeta{Name: c.Name + "-" + component, Namespace: c.Namespace}}); err != nil {
				return ctrl.Result{}, err
			}
			if err := r.apply(ctx, c, workload(c, component, digest, true)); err != nil {
				return ctrl.Result{}, err
			}
		}
		stopped, err := r.applicationsStopped(ctx, c)
		if err != nil {
			return ctrl.Result{}, err
		}
		if !stopped {
			return waiting("StoppingApplications", "Waiting for all application pods to terminate before migration")
		}
		if !completed {
			blockingMigration, err = r.blockingMigration(ctx, c, jobName, !exists)
			if err != nil {
				return ctrl.Result{}, err
			}
		}
		if blockingMigration != "" {
			return waiting("MigrationInProgress", blockingMigration)
		}
		if exists {
			if jobCondition(job, batchv1.JobFailed) {
				return waiting("MigrationFailed", "Initialization failed; correct the cause and delete the failed Job to retry")
			}
			return waiting("Migrating", "Database initialization is running")
		}
		ready, err := r.databasesReady(ctx, c)
		if err != nil {
			return ctrl.Result{}, err
		}
		if !ready {
			return waiting("DatabasesNotReady", "Waiting for bundled database pods and storage")
		}
		if err := r.Create(ctx, migration(c)); err != nil && !apierrors.IsAlreadyExists(err) {
			return ctrl.Result{}, err
		}
		return waiting("Migrating", "Database initialization is running")
	}

	ready := true
	for _, item := range []struct {
		name string
		cfg  bayou.WorkloadSpec
	}{{"web", c.Spec.Web}, {"engine", c.Spec.Engine}} {
		if err := r.apply(ctx, c, workload(c, item.name, digest, false)); err != nil {
			return ctrl.Result{}, err
		}
		if err := r.apply(ctx, c, pdb(c, item.name)); err != nil {
			return ctrl.Result{}, err
		}
		if item.cfg.Autoscaling != nil {
			if err := r.apply(ctx, c, hpa(c, item.name, item.cfg.Autoscaling)); err != nil {
				return ctrl.Result{}, err
			}
		} else if err := r.deleteOwned(ctx, c, &autoscalingv2.HorizontalPodAutoscaler{ObjectMeta: metav1.ObjectMeta{Name: c.Name + "-" + item.name, Namespace: c.Namespace}}); err != nil {
			return ctrl.Result{}, err
		}
		live := &appsv1.Deployment{}
		if err := r.reader().Get(ctx, types.NamespacedName{Name: c.Name + "-" + item.name, Namespace: c.Namespace}, live); err != nil {
			return ctrl.Result{}, err
		}
		if live.Status.ObservedGeneration < live.Generation || live.Spec.Replicas == nil || *live.Spec.Replicas < 1 || live.Status.UpdatedReplicas < *live.Spec.Replicas || live.Status.Replicas > live.Status.UpdatedReplicas || live.Status.AvailableReplicas < *live.Spec.Replicas {
			ready = false
		}
	}
	if !ready {
		return waiting("Progressing", "Waiting for application rollout and initial engine snapshot")
	}
	return ctrl.Result{RequeueAfter: 30 * time.Second}, r.setStatus(ctx, c, "Ready", "Application workloads are available", true)
}

func validate(c *bayou.BayouCluster) error {
	if len(validation.IsDNS1035Label(c.Name)) != 0 {
		return errors.New("name must be a DNS label starting with a lowercase letter for the generated Services")
	}
	web, werr := url.Parse(c.Spec.PublicURL)
	ingest, ierr := url.Parse(c.Spec.IngestURL)
	if werr != nil || ierr != nil || web.Hostname() == "" || ingest.Hostname() == "" || web.Scheme != "https" || ingest.Scheme != "https" || strings.EqualFold(web.Hostname(), ingest.Hostname()) {
		return errors.New("publicURL and ingestURL must be distinct HTTPS origins")
	}
	for _, u := range []*url.URL{web, ingest} {
		if u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
			return errors.New("publicURL and ingestURL must contain only an HTTPS origin")
		}
	}
	if c.Spec.Ingress != nil && (web.Port() != "" && web.Port() != "443" || ingest.Port() != "" && ingest.Port() != "443") {
		return errors.New("operator-managed Ingress requires HTTPS port 443")
	}
	for _, item := range []struct {
		name string
		cfg  bayou.WorkloadSpec
	}{{"web", c.Spec.Web}, {"engine", c.Spec.Engine}} {
		if item.cfg.Image == "" {
			return fmt.Errorf("%s image is required", item.name)
		}
		if cpu, ok := item.cfg.Resources.Requests[corev1.ResourceCPU]; ok && cpu.Sign() <= 0 {
			return fmt.Errorf("%s CPU request must be positive", item.name)
		}
	}
	return nil
}

func jobCondition(job *batchv1.Job, t batchv1.JobConditionType) bool {
	for _, c := range job.Status.Conditions {
		if c.Type == t && c.Status == corev1.ConditionTrue {
			return true
		}
	}
	return false
}

// blockingMigration reports another initialization that could still use the databases.
// When monitoring the selected incomplete Job, its own pod is expected to be active.
func (r *BayouClusterReconciler) blockingMigration(ctx context.Context, c *bayou.BayouCluster, jobName string, checkPods bool) (string, error) {
	selector := client.MatchingLabels(labels(c, "initialize"))
	jobs := &batchv1.JobList{}
	if err := r.reader().List(ctx, jobs, client.InNamespace(c.Namespace), selector); err != nil {
		return "", err
	}
	for i := range jobs.Items {
		other := &jobs.Items[i]
		if other.Name != jobName && metav1.IsControlledBy(other, c) && !jobCondition(other, batchv1.JobComplete) && !jobCondition(other, batchv1.JobFailed) {
			return "Waiting for another initialization Job to finish", nil
		}
	}
	if checkPods {
		// A superseded Job can still have live pods after terminal status or deletion.
		pods := &corev1.PodList{}
		if err := r.reader().List(ctx, pods, client.InNamespace(c.Namespace), selector); err != nil {
			return "", err
		}
		for _, pod := range pods.Items {
			if pod.Status.Phase != corev1.PodSucceeded && pod.Status.Phase != corev1.PodFailed {
				return "Waiting for an initialization pod to terminate", nil
			}
		}
	}
	return "", nil
}

func (r *BayouClusterReconciler) applicationsStopped(ctx context.Context, c *bayou.BayouCluster) (bool, error) {
	for _, component := range []string{"web", "engine"} {
		autoscaler := &autoscalingv2.HorizontalPodAutoscaler{}
		err := r.reader().Get(ctx, types.NamespacedName{Name: c.Name + "-" + component, Namespace: c.Namespace}, autoscaler)
		if err == nil {
			return false, nil
		}
		if !apierrors.IsNotFound(err) {
			return false, err
		}
		d := &appsv1.Deployment{}
		if err := r.reader().Get(ctx, types.NamespacedName{Name: c.Name + "-" + component, Namespace: c.Namespace}, d); err != nil {
			return false, err
		}
		if d.Status.ObservedGeneration < d.Generation || d.Status.Replicas != 0 {
			return false, nil
		}
		pods := &corev1.PodList{}
		if err := r.reader().List(ctx, pods, client.InNamespace(c.Namespace), client.MatchingLabels(labels(c, component))); err != nil {
			return false, err
		}
		if len(pods.Items) > 0 {
			return false, nil
		}
	}
	return true, nil
}

func (r *BayouClusterReconciler) databasesReady(ctx context.Context, c *bayou.BayouCluster) (bool, error) {
	for _, db := range []struct {
		name string
		cfg  bayou.DatabaseSpec
	}{{"postgres", c.Spec.Postgres}, {"clickhouse", c.Spec.ClickHouse}} {
		if db.cfg.Mode != "Managed" {
			continue
		}
		state := &appsv1.StatefulSet{}
		if err := r.reader().Get(ctx, types.NamespacedName{Name: c.Name + "-" + db.name, Namespace: c.Namespace}, state); err != nil {
			return false, err
		}
		if state.Status.ObservedGeneration < state.Generation || state.Status.ReadyReplicas != 1 {
			return false, nil
		}
	}
	return true, nil
}

func (r *BayouClusterReconciler) apply(ctx context.Context, c *bayou.BayouCluster, obj client.Object) error {
	previous := obj.DeepCopyObject().(client.Object)
	err := r.reader().Get(ctx, client.ObjectKeyFromObject(obj), previous)
	if err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	if err == nil && !metav1.IsControlledBy(previous, c) {
		return fmt.Errorf("refusing to adopt %T %s", obj, obj.GetName())
	}
	return r.Patch(ctx, obj, client.Apply, client.ForceOwnership, client.FieldOwner(fieldOwner))
}

func (r *BayouClusterReconciler) deleteOwned(ctx context.Context, c *bayou.BayouCluster, obj client.Object) error {
	if err := r.reader().Get(ctx, client.ObjectKeyFromObject(obj), obj); err != nil {
		return client.IgnoreNotFound(err)
	}
	if !metav1.IsControlledBy(obj, c) {
		return fmt.Errorf("refusing to delete unowned %T %s", obj, obj.GetName())
	}
	return client.IgnoreNotFound(r.Delete(ctx, obj, client.Preconditions{UID: ptr(obj.GetUID())}))
}

func (r *BayouClusterReconciler) readSecret(ctx context.Context, c *bayou.BayouCluster, name string, keys []string) (*corev1.Secret, error) {
	secret := &corev1.Secret{}
	if err := r.reader().Get(ctx, types.NamespacedName{Name: name, Namespace: c.Namespace}, secret); err != nil {
		return nil, fmt.Errorf("Secret %s is unavailable", name)
	}
	for _, key := range keys {
		if len(secret.Data[key]) == 0 {
			return nil, fmt.Errorf("Secret %s requires non-empty key %s", name, key)
		}
	}
	return secret, nil
}

func (r *BayouClusterReconciler) credentials(ctx context.Context, c *bayou.BayouCluster) (*corev1.Secret, error) {
	keys := append([]string{}, deploymentKeys...)
	if c.Spec.Postgres.Mode == "Managed" {
		keys = append(keys, "POSTGRES_PASSWORD", "DATABASE_URL")
	}
	if c.Spec.ClickHouse.Mode == "Managed" {
		keys = append(keys, "CLICKHOUSE_PASSWORD")
	}
	if c.Spec.DeploymentSecret == "" {
		current := &corev1.Secret{}
		err := r.reader().Get(ctx, types.NamespacedName{Name: secretName(c), Namespace: c.Namespace}, current)
		if apierrors.IsNotFound(err) {
			// Losing the encryption key must fail closed. New credentials would make
			// saved passwords unreadable and disagree with initialized database PVCs.
			for _, existing := range []client.Object{
				&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: c.Name + "-web", Namespace: c.Namespace}},
				&corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "data-" + c.Name + "-postgres-0", Namespace: c.Namespace}},
				&corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "data-" + c.Name + "-clickhouse-0", Namespace: c.Namespace}},
			} {
				lookup := r.reader().Get(ctx, client.ObjectKeyFromObject(existing), existing)
				if lookup == nil {
					return nil, errors.New("deployment Secret is missing from an existing installation; restore its backup")
				}
				if !apierrors.IsNotFound(lookup) {
					return nil, errors.New("cannot verify deployment credential recovery state")
				}
			}
			data := map[string][]byte{"BAYOU_ADMIN_USERNAME": []byte("admin")}
			for _, key := range append(append([]string{}, deploymentKeys[1:]...), "POSTGRES_PASSWORD", "CLICKHOUSE_PASSWORD") {
				bytes := make([]byte, 32)
				if _, err := rand.Read(bytes); err != nil {
					return nil, errors.New("cannot generate deployment credentials")
				}
				data[key] = []byte(base64.RawURLEncoding.EncodeToString(bytes))
				if key == "BAYOU_STORAGE_ENCRYPTION_KEY" {
					data[key] = []byte(base64.StdEncoding.EncodeToString(bytes))
				}
			}
			data["DATABASE_URL"] = []byte("postgres://bayoudb:" + string(data["POSTGRES_PASSWORD"]) + "@" + c.Name + "-postgres:5432/bayoudb")
			current = &corev1.Secret{
				ObjectMeta: metav1.ObjectMeta{Name: secretName(c), Namespace: c.Namespace, Labels: labels(c, "credentials"), Annotations: map[string]string{"bayoudb.io/retained": "true"}},
				Immutable:  ptr(true),
				Data:       data,
			}
			if err := r.Create(ctx, current); err != nil && !apierrors.IsAlreadyExists(err) {
				return nil, errors.New("cannot create deployment credentials")
			}
		} else if err != nil {
			return nil, errors.New("cannot read deployment credentials")
		} else if current.Labels["app.kubernetes.io/instance"] != c.Name || current.Annotations["bayoudb.io/retained"] != "true" {
			return nil, errors.New("generated credentials name is occupied; specify deploymentSecret explicitly")
		}
	}
	secret, err := r.readSecret(ctx, c, secretName(c), keys)
	if err != nil {
		return nil, err
	}
	encryption, err := base64.StdEncoding.DecodeString(string(secret.Data["BAYOU_STORAGE_ENCRYPTION_KEY"]))
	if err != nil || len(encryption) != 32 {
		return nil, errors.New("BAYOU_STORAGE_ENCRYPTION_KEY must encode exactly 32 bytes")
	}
	if len(secret.Data["BAYOU_AUTH_SECRET"]) < 32 {
		return nil, errors.New("BAYOU_AUTH_SECRET must contain at least 32 bytes")
	}
	if string(secret.Data["BAYOU_ENGINE_SYNC_TOKEN"]) == string(secret.Data["BAYOU_VALIDATION_INGEST_TOKEN"]) {
		return nil, errors.New("sync and validation credentials must be distinct")
	}
	return secret, nil
}

func (r *BayouClusterReconciler) setStatus(ctx context.Context, c *bayou.BayouCluster, phase, message string, ready bool) error {
	before := c.DeepCopy()
	c.Status.ObservedGeneration = c.Generation
	c.Status.Phase = phase
	c.Status.DeploymentSecret = secretName(c)
	c.Status.MigrationJob = migrationName(c)
	value := metav1.ConditionFalse
	if ready {
		value = metav1.ConditionTrue
	}
	meta.SetStatusCondition(&c.Status.Conditions, metav1.Condition{Type: "Ready", Status: value, Reason: phase, Message: message, ObservedGeneration: c.Generation})
	if reflect.DeepEqual(before.Status, c.Status) {
		return nil
	}
	return r.Status().Patch(ctx, c, client.MergeFrom(before))
}

func (r *BayouClusterReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).For(&bayou.BayouCluster{}).Owns(&appsv1.Deployment{}).Owns(&appsv1.StatefulSet{}).Owns(&corev1.Service{}).Owns(&corev1.ServiceAccount{}).Owns(&batchv1.Job{}).Owns(&autoscalingv2.HorizontalPodAutoscaler{}).Owns(&policyv1.PodDisruptionBudget{}).Owns(&networkingv1.Ingress{}).Complete(r)
}
