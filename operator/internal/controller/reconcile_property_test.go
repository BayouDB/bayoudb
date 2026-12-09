package controller

import (
	"bytes"
	"context"
	"encoding/base64"
	"reflect"
	"strconv"
	"strings"
	"testing"

	bayou "bayoudb/operator/api/v1alpha1"
	"hegel.dev/go/hegel"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/managedfields"
	"k8s.io/apimachinery/pkg/util/validation"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"
)

func operatorTestScheme(t *testing.T) *runtime.Scheme {
	t.Helper()
	scheme := runtime.NewScheme()
	mustTest(t, clientgoscheme.AddToScheme(scheme))
	mustTest(t, bayou.AddToScheme(scheme))
	return scheme
}

func decisionClient(scheme *runtime.Scheme) *fake.ClientBuilder {
	// Decision tests intercept SSA; don't build an additional apply scheme for every draw.
	return fake.NewClientBuilder().WithScheme(scheme).WithTypeConverters(managedfields.NewDeducedTypeConverter())
}

func deploymentCredentials(c *bayou.BayouCluster) *corev1.Secret {
	return &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Namespace: c.Namespace, Name: c.Spec.DeploymentSecret}, Data: map[string][]byte{
		"BAYOU_ADMIN_USERNAME": []byte("admin"), "BAYOU_ADMIN_PASSWORD": []byte("fake-password"),
		"BAYOU_AUTH_SECRET":            bytes.Repeat([]byte("a"), 32),
		"BAYOU_STORAGE_ENCRYPTION_KEY": []byte(base64.StdEncoding.EncodeToString(make([]byte, 32))),
		"BAYOU_ENGINE_SYNC_TOKEN":      []byte("sync"), "BAYOU_VALIDATION_INGEST_TOKEN": []byte("validation"),
	}}
}

// The fake stores live objects/status and records apply intent. It does not
// simulate managed fields or workload controllers; TestReconcileAPI covers SSA.
func reconciliationFixture(scheme *runtime.Scheme, c *bayou.BayouCluster, applied *[]client.Object, extra ...client.Object) *BayouClusterReconciler {
	c.Spec.DeploymentSecret = "supplied"
	objects := append([]client.Object{c, deploymentCredentials(c),
		&corev1.Secret{ObjectMeta: metav1.ObjectMeta{Namespace: c.Namespace, Name: c.Spec.Postgres.ExternalSecret}, Data: map[string][]byte{"DATABASE_URL": []byte("postgres://pg")}},
		&corev1.Secret{ObjectMeta: metav1.ObjectMeta{Namespace: c.Namespace, Name: c.Spec.ClickHouse.ExternalSecret}, Data: map[string][]byte{
			"CLICKHOUSE_URL": []byte("https://ch"), "CLICKHOUSE_DB": []byte("db"), "CLICKHOUSE_USER": []byte("user"), "CLICKHOUSE_PASSWORD": []byte("fake-password"),
		}},
	}, extra...)
	api := decisionClient(scheme).WithStatusSubresource(c).WithObjects(objects...).Build()
	writer := interceptor.NewClient(api, interceptor.Funcs{
		Patch: func(_ context.Context, _ client.WithWatch, obj client.Object, _ client.Patch, _ ...client.PatchOption) error {
			*applied = append(*applied, obj)
			return nil
		},
	})
	return &BayouClusterReconciler{Client: writer, APIReader: api}
}

func runReconcileProperty(t *hegel.T, r *BayouClusterReconciler, c *bayou.BayouCluster) bayou.BayouClusterStatus {
	ctx := context.Background()
	key := client.ObjectKeyFromObject(c)
	if _, err := r.Reconcile(ctx, ctrl.Request{NamespacedName: key}); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	var live bayou.BayouCluster
	if err := r.Get(ctx, key, &live); err != nil {
		t.Fatalf("read status: %v", err)
	}
	return live.Status
}

func TestReconcileRollbackWaitsForSupersededInitialization(t *testing.T) {
	scheme := operatorTestScheme(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		revision := hegel.Draw(t, hegel.Integers(1, 1000))
		c.Spec.MigrationRevision = strconv.Itoa(revision + 1)
		newer := migration(c)
		job := hegel.Draw(t, hegel.SampledFrom([]string{"running", "completed", "failed", "deleted"}))
		var objects []client.Object
		switch job {
		case "completed":
			newer.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}
		case "failed":
			newer.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue}}
		}
		if job != "deleted" {
			objects = append(objects, newer)
		}
		phase := hegel.Draw(t, hegel.SampledFrom([]corev1.PodPhase{"", corev1.PodPending, corev1.PodRunning, corev1.PodSucceeded, corev1.PodFailed}))
		if phase != "" {
			pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "migration-pod", Namespace: c.Namespace, Labels: newer.Labels}, Status: corev1.PodStatus{Phase: phase}}
			objects = append(objects, pod)
		}
		c.Spec.MigrationRevision = strconv.Itoa(revision)
		receipt := migration(c)
		receipt.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}
		objects = append(objects, receipt)
		for _, item := range []struct {
			component string
			config    *bayou.WorkloadSpec
		}{{"web", &c.Spec.Web}, {"engine", &c.Spec.Engine}} {
			objects = append(objects, workload(c, item.component, "before", true))
			if hegel.Draw(t, hegel.Booleans()) {
				item.config.Autoscaling = &bayou.AutoscalingSpec{MaxReplicas: 4}
				// Drifted autoscalers must be removed when the offline gate is held.
				objects = append(objects, hpa(c, item.component, item.config.Autoscaling))
			}
		}
		var applied []client.Object
		r := reconciliationFixture(scheme, c, &applied, objects...)
		status := runReconcileProperty(t, r, c)
		blocked := job == "running" || phase == corev1.PodPending || phase == corev1.PodRunning
		wantPhase := "Progressing" // Live workloads still reflect the paused revision.
		if blocked {
			wantPhase = "MigrationInProgress"
		}
		if status.Phase != wantPhase {
			t.Fatalf("rollback with job=%s pod=%s: phase %s, want %s", job, phase, status.Phase, wantPhase)
		}
		deployments, autoscalers := 0, 0
		for _, obj := range applied {
			switch value := obj.(type) {
			case *appsv1.Deployment:
				deployments++
				if paused := reflect.DeepEqual(value.Spec.Replicas, ptr(int32(0))); paused != blocked {
					t.Fatalf("%s paused=%t, want %t", value.Name, paused, blocked)
				}
			case *autoscalingv2.HorizontalPodAutoscaler:
				autoscalers++
			case *corev1.Secret:
				t.Fatal("reconcile attempted to modify externally supplied credentials")
			}
		}
		wantHPAs := 0
		for _, item := range []struct {
			component string
			cfg       bayou.WorkloadSpec
		}{{"web", c.Spec.Web}, {"engine", c.Spec.Engine}} {
			if !blocked && item.cfg.Autoscaling != nil {
				wantHPAs++
			}
			if blocked {
				err := r.Get(context.Background(), client.ObjectKey{Name: c.Name + "-" + item.component, Namespace: c.Namespace}, &autoscalingv2.HorizontalPodAutoscaler{})
				if client.IgnoreNotFound(err) != nil || err == nil {
					t.Fatalf("%s autoscaler remains after migration pause: %v", item.component, err)
				}
			}
		}
		if deployments != 2 || autoscalers != wantHPAs {
			t.Fatalf("applied %d Deployments and %d HPAs; want 2 and %d", deployments, autoscalers, wantHPAs)
		}
	}, hegel.WithDerandomize(true))
}

func TestReconcileReadyRequiresCurrentReplicaCohort(t *testing.T) {
	scheme := operatorTestScheme(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		c.Generation = hegel.Draw(t, hegel.Integers(int64(1), int64(1000)))
		job := migration(c)
		job.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}
		objects := []client.Object{job}
		vary := hegel.Draw(t, hegel.SampledFrom([]string{"web", "engine"}))
		wantReady := true
		for _, item := range []struct {
			component string
			config    *bayou.WorkloadSpec
		}{{"web", &c.Spec.Web}, {"engine", &c.Spec.Engine}} {
			desired := hegel.Draw(t, hegel.Integers(int32(1), int32(32)))
			item.config.Replicas = desired
			d := workload(c, item.component, "current", false)
			d.Generation = c.Generation
			currentAvailable, old, oldAvailable, seen := desired, int32(0), int32(0), true
			if item.component == vary {
				currentAvailable -= hegel.Draw(t, hegel.OneOf(hegel.Just(int32(0)), hegel.Integers(int32(0), desired)))
				old = hegel.Draw(t, hegel.Integers(int32(0), int32(1)))
				oldAvailable = hegel.Draw(t, hegel.Integers(int32(0), old))
				seen = hegel.Draw(t, hegel.Booleans())
			}
			d.Status = appsv1.DeploymentStatus{Replicas: desired + old, UpdatedReplicas: desired, AvailableReplicas: currentAvailable + oldAvailable, ObservedGeneration: c.Generation}
			if !seen {
				d.Status.ObservedGeneration--
			}
			objects = append(objects, d)
			wantReady = wantReady && seen && old == 0 && currentAvailable == desired
		}
		var applied []client.Object
		r := reconciliationFixture(scheme, c, &applied, objects...)
		status := runReconcileProperty(t, r, c)
		wantPhase := "Progressing"
		if wantReady {
			wantPhase = "Ready"
		}
		if status.Phase != wantPhase || meta.IsStatusConditionTrue(status.Conditions, "Ready") != wantReady || status.ObservedGeneration != c.Generation {
			t.Fatalf("rollout decided %+v, expected %s (generation %d)", status, wantPhase, c.Generation)
		}
	}, hegel.WithDerandomize(true))
}

func TestApplyAndDeleteOwnedUseControllerIdentity(t *testing.T) {
	scheme := operatorTestScheme(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		desired := service(c, "web", 3000)
		object := desired.DeepCopy()
		object.UID = "service-uid"
		relation := hegel.Draw(t, hegel.SampledFrom([]string{"absent", "owned", "stale-uid", "not-controller", "unowned"}))
		builder := decisionClient(scheme)
		switch relation {
		case "stale-uid":
			object.OwnerReferences[0].UID += "-stale"
		case "not-controller":
			object.OwnerReferences[0].Controller = ptr(false)
		case "unowned":
			object.OwnerReferences = nil
		}
		if relation != "absent" {
			builder.WithObjects(object)
		}
		api := builder.Build()
		writes, deletes := 0, 0
		writer := interceptor.NewClient(api, interceptor.Funcs{
			Patch: func(_ context.Context, _ client.WithWatch, _ client.Object, patch client.Patch, opts ...client.PatchOption) error {
				writes++
				options := (&client.PatchOptions{}).ApplyOptions(opts)
				if patch.Type() != types.ApplyPatchType || options.FieldManager != "bayoudb-operator" || !reflect.DeepEqual(options.Force, ptr(true)) {
					t.Fatal("patch did not use operator-owned SSA")
				}
				return nil
			},
			Delete: func(_ context.Context, _ client.WithWatch, _ client.Object, opts ...client.DeleteOption) error {
				deletes++
				options := (&client.DeleteOptions{}).ApplyOptions(opts)
				if options.Preconditions == nil || !reflect.DeepEqual(options.Preconditions.UID, ptr(object.UID)) {
					t.Fatal("deletion lacked a UID precondition")
				}
				return nil
			},
		})
		r := &BayouClusterReconciler{Client: writer, APIReader: api}
		ctx := context.Background()
		mayWrite := relation == "absent" || relation == "owned"
		if err := r.apply(ctx, c, desired); (err == nil) != mayWrite || (writes == 1) != mayWrite {
			t.Fatalf("apply with %s owner: writes=%d err=%v", relation, writes, err)
		}
		if err := r.deleteOwned(ctx, c, desired); (err == nil) != mayWrite || (deletes == 1) != (relation == "owned") {
			t.Fatalf("delete with %s owner: deletes=%d err=%v", relation, deletes, err)
		}
	})
}

func TestValidateRejectsNamesThatCannotIdentifyServices(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		c.Name = hegel.Draw(t, hegel.SampledFrom([]string{"", "0", "other.", "other-"})) + c.Name
		want := len(validation.IsDNS1035Label(c.Name+"-web")) == 0
		if got := validate(c); (got == nil) != want {
			t.Fatalf("validate(%q)=%v; usable Service name=%t", c.Name, got, want)
		}
	}, hegel.WithDerandomize(true))
}

func TestValidateHTTPSOrigins(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		variant := hegel.Draw(t, hegel.SampledFrom([]string{"distinct", "same", "case-only", "path", "query", "fragment", "userinfo", "http", "missing-host", "non-default-port"}))
		managed := hegel.Draw(t, hegel.Booleans())
		if managed {
			c.Spec.Ingress = &bayou.IngressSpec{TLSSecretName: "tls"}
		}
		origin := c.Spec.IngestURL
		switch variant {
		case "same":
			origin = c.Spec.PublicURL + ":443"
		case "case-only":
			origin = "https://" + strings.ToUpper(strings.TrimPrefix(c.Spec.PublicURL, "https://"))
		case "path":
			origin += "/extra"
		case "query":
			origin += "?field=1"
		case "fragment":
			origin += "#section"
		case "userinfo":
			origin = "https://user@" + strings.TrimPrefix(origin, "https://")
		case "http":
			origin = "http://" + strings.TrimPrefix(origin, "https://")
		case "missing-host":
			origin = "https://"
		case "non-default-port":
			origin += ":8443"
		default:
			if hegel.Draw(t, hegel.Booleans()) {
				origin += ":443"
			}
		}
		if hegel.Draw(t, hegel.Booleans()) {
			c.Spec.IngestURL = origin
		} else if variant != "same" && variant != "case-only" {
			c.Spec.PublicURL = origin
			c.Spec.IngestURL = "https://" + c.Name + ".second-ingest.example"
		} else {
			c.Spec.IngestURL = origin
		}
		want := variant == "distinct" || variant == "non-default-port" && !managed
		if err := validate(c); (err == nil) != want {
			t.Fatalf("%s managed=%t: validate=%v; want accepted=%t", variant, managed, err, want)
		}
	}, hegel.WithDerandomize(true))
}

func TestValidateWorkloadImageAndCPU(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		cfg := hegel.Draw(t, hegel.SampledFrom([]*bayou.WorkloadSpec{&c.Spec.Web, &c.Spec.Engine}))
		image := hegel.Draw(t, hegel.Booleans())
		cpu := hegel.Draw(t, hegel.Integers(int64(-1000), int64(1000)))
		supplied := hegel.Draw(t, hegel.Booleans())
		if !image {
			cfg.Image = ""
		}
		if supplied {
			cfg.Resources.Requests = corev1.ResourceList{corev1.ResourceCPU: *resource.NewMilliQuantity(cpu, resource.DecimalSI)}
		}
		want := image && (!supplied || cpu > 0)
		if err := validate(c); (err == nil) != want {
			t.Fatalf("image=%t CPU=%d supplied=%t: validate=%v; want accepted=%t", image, cpu, supplied, err, want)
		}
	})
}

func TestCredentialsEnforceModeSpecificKeysAndBoundaries(t *testing.T) {
	scheme := operatorTestScheme(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		c.Spec.DeploymentSecret = "supplied"
		c.Spec.Postgres = drawDatabaseSpec(t, "postgres")
		c.Spec.ClickHouse = drawDatabaseSpec(t, "clickhouse")
		secret := deploymentCredentials(c)
		authLen := hegel.Draw(t, hegel.SampledFrom([]int{0, 31, 32, 33, 64}))
		keyLen := hegel.Draw(t, hegel.SampledFrom([]int{0, 31, 32, 33}))
		encryptedKey := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("k"), keyLen))
		badEncoding := hegel.Draw(t, hegel.Booleans())
		if badEncoding {
			encryptedKey += "%"
		}
		shared := hegel.Draw(t, hegel.Booleans())
		if shared {
			secret.Data["BAYOU_VALIDATION_INGEST_TOKEN"] = secret.Data["BAYOU_ENGINE_SYNC_TOKEN"]
		}
		secret.Data["BAYOU_AUTH_SECRET"] = bytes.Repeat([]byte("a"), authLen)
		secret.Data["BAYOU_STORAGE_ENCRYPTION_KEY"] = []byte(encryptedKey)
		omitted := hegel.Draw(t, hegel.SampledFrom([]string{"", "BAYOU_ADMIN_PASSWORD", "DATABASE_URL", "POSTGRES_PASSWORD", "CLICKHOUSE_PASSWORD"}))
		for _, key := range []string{"DATABASE_URL", "POSTGRES_PASSWORD", "CLICKHOUSE_PASSWORD"} {
			secret.Data[key] = []byte("fixture")
		}
		delete(secret.Data, omitted)
		missingRequired := omitted == "BAYOU_ADMIN_PASSWORD" || c.Spec.Postgres.Mode == "Managed" && (omitted == "DATABASE_URL" || omitted == "POSTGRES_PASSWORD") || c.Spec.ClickHouse.Mode == "Managed" && omitted == "CLICKHOUSE_PASSWORD"
		api := decisionClient(scheme).WithObjects(secret).Build()
		r := &BayouClusterReconciler{APIReader: api}
		got, err := r.credentials(context.Background(), c)
		want := !missingRequired && !shared && authLen >= 32 && keyLen == 32 && !badEncoding
		if (err == nil) != want || (got != nil) != want {
			t.Fatalf("credentials accept=%t, want %t: %v", err == nil, want, err)
		}
		if want && (!reflect.DeepEqual(got.Data, secret.Data) || got.Name != secret.Name || got.Namespace != secret.Namespace || len(got.OwnerReferences) != 0) {
			t.Fatal("supplied Secret changed during validation")
		}
	})
}

func TestApplicationsStoppedRequiresNoAutoscalerOrPods(t *testing.T) {
	scheme := operatorTestScheme(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		blocker := hegel.Draw(t, hegel.SampledFrom([]string{"none", "autoscaler", "draining", "pending", "stale", "replicas"}))
		target := hegel.Draw(t, hegel.SampledFrom([]string{"web", "engine"}))
		var objects []client.Object
		for _, component := range []string{"web", "engine"} {
			d := workload(c, component, "", true)
			d.Generation, d.Status.ObservedGeneration = 2, 2
			if component == target {
				switch blocker {
				case "autoscaler":
					objects = append(objects, hpa(c, component, &bayou.AutoscalingSpec{MaxReplicas: 3}))
				case "draining", "pending":
					pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "pod", Namespace: c.Namespace, Labels: d.Spec.Template.Labels}}
					if blocker == "draining" {
						pod.DeletionTimestamp = ptr(metav1.Now())
						pod.Finalizers = []string{"test/drain"}
					}
					objects = append(objects, pod)
				case "stale":
					d.Status.ObservedGeneration--
				case "replicas":
					d.Status.Replicas = 1
				}
			}
			objects = append(objects, d)
		}
		// An identically labeled pod in another namespace must never gate migration.
		other := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "elsewhere", Namespace: "different", Labels: workload(c, target, "", true).Spec.Template.Labels}}
		api := decisionClient(scheme).WithObjects(append(objects, other)...).Build()
		r := &BayouClusterReconciler{APIReader: api}
		if stopped, err := r.applicationsStopped(context.Background(), c); err != nil || stopped != (blocker == "none") {
			t.Fatalf("%s blocked by %s: stopped=%t err=%v", target, blocker, stopped, err)
		}
	})
}

func TestDatabasesReadyRequiresOnlyManagedReplicas(t *testing.T) {
	scheme := operatorTestScheme(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		wantReady := true
		var objects []client.Object
		for _, item := range []struct {
			component string
			config    *bayou.DatabaseSpec
		}{{"postgres", &c.Spec.Postgres}, {"clickhouse", &c.Spec.ClickHouse}} {
			cfg := drawDatabaseSpec(t, item.component)
			*item.config = cfg
			if cfg.Managed == nil {
				continue
			}
			sts := database(c, item.component, cfg)
			replicas := hegel.Draw(t, hegel.Integers(int32(0), int32(2)))
			seen := hegel.Draw(t, hegel.Booleans())
			sts.Generation, sts.Status.ObservedGeneration, sts.Status.ReadyReplicas = 2, 2, replicas
			if !seen {
				sts.Status.ObservedGeneration--
			}
			objects = append(objects, sts)
			wantReady = wantReady && seen && replicas == 1
		}
		api := decisionClient(scheme).WithObjects(objects...).Build()
		r := &BayouClusterReconciler{APIReader: api}
		if ready, err := r.databasesReady(context.Background(), c); err != nil || ready != wantReady {
			t.Fatalf("database readiness=(%t, %v), want %t", ready, err, wantReady)
		}
	})
}
