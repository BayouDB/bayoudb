package controller

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	bayou "bayoudb/operator/api/v1alpha1"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/discovery"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	"sigs.k8s.io/yaml"
)

func sample() *bayou.BayouCluster {
	return &bayou.BayouCluster{
		TypeMeta:   metav1.TypeMeta{APIVersion: bayou.GroupVersion.String(), Kind: "BayouCluster"},
		ObjectMeta: metav1.ObjectMeta{Name: "test", Namespace: "default"},
		Spec: bayou.BayouClusterSpec{
			PublicURL:  "https://console.example.com",
			IngestURL:  "https://ingest.example.com",
			Postgres:   bayou.DatabaseSpec{Mode: "External", ExternalSecret: "pg"},
			ClickHouse: bayou.DatabaseSpec{Mode: "External", ExternalSecret: "ch"},
			Web:        bayou.WorkloadSpec{Image: "private.example/bayou-web:v1"},
			Engine:     bayou.WorkloadSpec{Image: "private.example/bayou-engine:v1"},
		},
	}
}

func TestResourceBoundaries(t *testing.T) {
	for _, pgManaged := range []bool{false, true} {
		for _, chManaged := range []bool{false, true} {
			c := sample()
			managed := bayou.DatabaseSpec{Mode: "Managed", Managed: &bayou.ManagedDatabaseSpec{Image: "database:v1", Storage: "10Gi"}}
			if pgManaged {
				c.Spec.Postgres = managed
			}
			if chManaged {
				c.Spec.ClickHouse = managed
			}
			count := 0
			for _, obj := range staticResources(c) {
				if state, ok := obj.(*appsv1.StatefulSet); ok {
					count++
					if *state.Spec.Replicas != 1 || state.Spec.PersistentVolumeClaimRetentionPolicy.WhenDeleted != appsv1.RetainPersistentVolumeClaimRetentionPolicyType {
						t.Fatal("database replicas or retention unsafe")
					}
				}
			}
			expected := 0
			if pgManaged {
				expected++
			}
			if chManaged {
				expected++
			}
			if count != expected {
				t.Fatalf("got %d databases; expected %d", count, expected)
			}
			// Data plane must never receive database or administrative credentials.
			for _, v := range engineEnv(c) {
				if strings.Contains(v.Name, "PASSWORD") || strings.Contains(v.Name, "DATABASE") || strings.Contains(v.Name, "ADMIN") {
					t.Fatal("engine received privileged configuration")
				}
			}
		}
	}
}

func TestMigrationIdentity(t *testing.T) {
	c := sample()
	name := migrationName(c)
	c.Spec.Engine.Replicas = 4
	if migrationName(c) != name {
		t.Fatal("replica-only changes must not rerun migrations")
	}
	c.Spec.Web.Image = "private.example/bayou-web:v2"
	if migrationName(c) == name {
		t.Fatal("new release did not change migration identity")
	}
	c.Spec.Web.Autoscaling = &bayou.AutoscalingSpec{MaxReplicas: 8}
	if workload(c, "web", "checksum", false).Spec.Replicas != nil {
		t.Fatal("operator is claiming HPA replica ownership")
	}
	if *workload(c, "web", "checksum", true).Spec.Replicas != 0 {
		t.Fatal("migration did not pause autoscaling workload")
	}
}

func TestPrivateIngressTrust(t *testing.T) {
	c := sample()
	c.Spec.IngressCASecret = "private-ingress-ca"
	for _, component := range []string{"web", "engine"} {
		pod := workload(c, component, "checksum", false).Spec.Template.Spec
		if len(pod.Volumes) != 1 || pod.Volumes[0].Secret.SecretName != "private-ingress-ca" {
			t.Fatal("private ingress roots not mounted")
		}
		wanted := "NODE_EXTRA_CA_CERTS"
		if component == "engine" {
			wanted = "BAYOU_CONTROL_PLANE_CA_FILE"
		}
		found := false
		for _, value := range pod.Containers[0].Env {
			if value.Name == wanted {
				found = true
			}
		}
		if !found {
			t.Fatalf("%s does not use the configured ingress roots", component)
		}
	}
	c.Spec.Postgres = bayou.DatabaseSpec{Mode: "Managed", Managed: &bayou.ManagedDatabaseSpec{Image: "postgres:18.4-alpine", Storage: "10Gi"}}
	db := database(c, "postgres", c.Spec.Postgres).Spec.Template.Spec
	if len(db.Volumes) != 0 || len(db.Containers[0].VolumeMounts) != 1 {
		t.Fatal("ingress trust leaked into database volume mounts")
	}
}

func TestReconcileAPI(t *testing.T) {
	if os.Getenv("KUBEBUILDER_ASSETS") == "" {
		t.Skip("set KUBEBUILDER_ASSETS to run real API-server integration tests (see operator/README.md)")
	}
	environment := &envtest.Environment{CRDDirectoryPaths: []string{filepath.Join("..", "..", "..", "deploy", "helm", "bayoudb-operator", "crds")}, ErrorIfCRDPathMissing: true}
	config, err := environment.Start()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := environment.Stop(); err != nil {
			t.Error(err)
		}
	})
	scheme := runtime.NewScheme()
	mustTest(t, clientgoscheme.AddToScheme(scheme))
	mustTest(t, bayou.AddToScheme(scheme))
	api, err := client.New(config, client.Options{Scheme: scheme})
	mustTest(t, err)
	reconciler := &BayouClusterReconciler{Client: api, APIReader: api, Scheme: scheme}
	ctx := context.Background()
	discoveryClient, err := discovery.NewDiscoveryClientForConfig(config)
	mustTest(t, err)
	serverVersion, err := discoveryClient.ServerVersion()
	mustTest(t, err)
	minor, err := strconv.Atoi(strings.TrimSuffix(serverVersion.Minor, "+"))
	mustTest(t, err)
	get := func(t *testing.T, obj client.Object, name, namespace string) {
		t.Helper()
		mustTest(t, api.Get(ctx, types.NamespacedName{Name: name, Namespace: namespace}, obj))
	}
	run := func(t *testing.T, c *bayou.BayouCluster) {
		t.Helper()
		_, err := reconciler.Reconcile(ctx, ctrl.Request{NamespacedName: client.ObjectKeyFromObject(c)})
		mustTest(t, err)
		get(t, c, c.Name, c.Namespace)
	}
	observeStopped := func(t *testing.T, c *bayou.BayouCluster) {
		t.Helper()
		for _, name := range []string{"web", "engine"} {
			d := &appsv1.Deployment{}
			get(t, d, c.Name+"-"+name, c.Namespace)
			d.Status = appsv1.DeploymentStatus{ObservedGeneration: d.Generation}
			mustTest(t, api.Status().Update(ctx, d))
		}
	}
	complete := func(t *testing.T, c *bayou.BayouCluster) {
		job := &batchv1.Job{}
		get(t, job, migrationName(c), c.Namespace)
		now := metav1.Now()
		job.Status.StartTime = &now
		job.Status.CompletionTime = &now
		job.Status.Succeeded = 1
		job.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue, LastTransitionTime: now}}
		if minor >= 31 {
			job.Status.Conditions = append(job.Status.Conditions, batchv1.JobCondition{Type: batchv1.JobSuccessCriteriaMet, Status: corev1.ConditionTrue, LastTransitionTime: now})
		}
		mustTest(t, api.Status().Update(ctx, job))
	}
	fresh := func(t *testing.T, namespace string) *bayou.BayouCluster {
		t.Helper()
		mustTest(t, api.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: namespace}}))
		c := sample()
		c.Namespace = namespace
		for _, s := range []*corev1.Secret{
			{ObjectMeta: metav1.ObjectMeta{Name: "pg", Namespace: namespace}, Data: map[string][]byte{"DATABASE_URL": []byte("postgres://user:password@postgres/bayoudb")}},
			{
				ObjectMeta: metav1.ObjectMeta{Name: "ch", Namespace: namespace},
				Data: map[string][]byte{
					"CLICKHOUSE_URL":      []byte("https://clickhouse.example.com"),
					"CLICKHOUSE_DB":       []byte("bayoudb"),
					"CLICKHOUSE_USER":     []byte("bayoudb"),
					"CLICKHOUSE_PASSWORD": []byte("password"),
				},
			},
		} {
			mustTest(t, api.Create(ctx, s))
		}
		mustTest(t, api.Create(ctx, c))
		return c
	}

	t.Run("gate, HPA ownership, drift, failure, recovery", func(t *testing.T) {
		c := fresh(t, "gate")
		c.Spec.Web.Autoscaling = &bayou.AutoscalingSpec{MinReplicas: 2, MaxReplicas: 8, TargetCPUUtilization: 60}
		mustTest(t, api.Update(ctx, c))
		run(t, c)
		if c.Status.Phase != "StoppingApplications" {
			t.Fatalf("unexpected phase %s", c.Status.Phase)
		}
		missing := &batchv1.Job{}
		if !apierrors.IsNotFound(api.Get(ctx, types.NamespacedName{Name: migrationName(c), Namespace: c.Namespace}, missing)) {
			t.Fatal("migration ran before deployments observed stop")
		}
		observeStopped(t, c)
		// Terminating pods must delay schema changes even after replica status is zero.
		pod := &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "draining", Namespace: c.Namespace, Labels: labels(c, "engine"), Finalizers: []string{"test/drain"}},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "test", Image: "test:v1"}}},
		}
		mustTest(t, api.Create(ctx, pod))
		mustTest(t, api.Delete(ctx, pod))
		run(t, c)
		if c.Status.Phase != "StoppingApplications" {
			t.Fatal("terminating application pod was ignored")
		}
		get(t, pod, pod.Name, pod.Namespace)
		pod.Finalizers = nil
		mustTest(t, api.Update(ctx, pod))
		run(t, c)
		if c.Status.Phase != "Migrating" {
			t.Fatalf("expected migration, got %s", c.Status.Phase)
		}
		complete(t, c)
		run(t, c)
		for _, component := range []string{"web", "engine"} {
			deployment := &appsv1.Deployment{}
			get(t, deployment, c.Name+"-"+component, c.Namespace)
			deployment.Status = appsv1.DeploymentStatus{ObservedGeneration: deployment.Generation, Replicas: *deployment.Spec.Replicas, ReadyReplicas: *deployment.Spec.Replicas, UpdatedReplicas: *deployment.Spec.Replicas, AvailableReplicas: *deployment.Spec.Replicas}
			mustTest(t, api.Status().Update(ctx, deployment))
		}
		run(t, c)
		if c.Status.Phase != "Ready" {
			t.Fatalf("available workloads did not become Ready: %s", c.Status.Phase)
		}
		scaled := &appsv1.Deployment{}
		get(t, scaled, c.Name+"-web", c.Namespace)
		scaled.Spec.Replicas = ptr(int32(6))
		mustTest(t, api.Update(ctx, scaled, client.FieldOwner("horizontal-pod-autoscaler")))
		for range 3 {
			run(t, c)
		}
		get(t, scaled, c.Name+"-web", c.Namespace)
		if *scaled.Spec.Replicas != 6 {
			t.Fatalf("operator overwrote HPA replicas: %d", *scaled.Spec.Replicas)
		}
		// Self-heal an edited image and deleted service.
		scaled.Spec.Template.Spec.Containers[0].Image = "wrong:v1"
		mustTest(t, api.Update(ctx, scaled))
		svc := &corev1.Service{}
		get(t, svc, c.Name+"-web", c.Namespace)
		mustTest(t, api.Delete(ctx, svc))
		run(t, c)
		get(t, scaled, c.Name+"-web", c.Namespace)
		get(t, svc, c.Name+"-web", c.Namespace)
		if scaled.Spec.Template.Spec.Containers[0].Image != c.Spec.Web.Image {
			t.Fatal("workload drift was not repaired")
		}
		// Turning autoscaling off restores a fixed count and removes the HPA.
		c.Spec.Web.Autoscaling = nil
		c.Spec.Web.Replicas = 3
		mustTest(t, api.Update(ctx, c))
		run(t, c)
		get(t, scaled, c.Name+"-web", c.Namespace)
		if *scaled.Spec.Replicas != 3 {
			t.Fatal("fixed replica count not restored")
		}
		if !apierrors.IsNotFound(api.Get(ctx, types.NamespacedName{Name: c.Name + "-web", Namespace: c.Namespace}, &autoscalingv2.HorizontalPodAutoscaler{})) {
			t.Fatal("disabled HPA retained")
		}
		c.Spec.Web.Image = "private.example/bayou-web:v2"
		mustTest(t, api.Update(ctx, c))
		run(t, c)
		if c.Status.Phase != "StoppingApplications" {
			t.Fatal("upgrade did not quiesce application")
		}
		observeStopped(t, c)
		run(t, c)
		job := &batchv1.Job{}
		get(t, job, migrationName(c), c.Namespace)
		now := metav1.Now()
		job.Status.StartTime = &now
		job.Status.Conditions = []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded", LastTransitionTime: now}}
		if minor >= 31 {
			job.Status.Conditions = append(job.Status.Conditions, batchv1.JobCondition{Type: batchv1.JobFailureTarget, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded", LastTransitionTime: now})
		}
		mustTest(t, api.Status().Update(ctx, job))
		run(t, c)
		if c.Status.Phase != "MigrationFailed" {
			t.Fatalf("unexpected failed phase %s", c.Status.Phase)
		}
		get(t, scaled, c.Name+"-web", c.Namespace)
		if *scaled.Spec.Replicas != 0 {
			t.Fatal("failed migration allowed serving")
		}
		mustTest(t, api.Delete(ctx, job, client.PropagationPolicy(metav1.DeletePropagationBackground)))
		run(t, c)
		complete(t, c)
		run(t, c)
		get(t, scaled, c.Name+"-web", c.Namespace)
		if *scaled.Spec.Replicas != 3 {
			t.Fatal("migration recovery did not resume applications")
		}
	})

	t.Run("credentials retained and never regenerated for an existing deployment", func(t *testing.T) {
		c := fresh(t, "credentials")
		run(t, c)
		secret := &corev1.Secret{}
		get(t, secret, secretName(c), c.Namespace)
		if len(secret.OwnerReferences) > 0 || secret.Immutable == nil || !*secret.Immutable {
			t.Fatal("generated credentials lack retention or immutability")
		}
		original := checksum(secret)
		run(t, c)
		get(t, secret, secret.Name, secret.Namespace)
		if checksum(secret) != original {
			t.Fatal("credentials changed during reconciliation")
		}
		mustTest(t, api.Delete(ctx, secret))
		run(t, c)
		if c.Status.Phase != "SecretsNotReady" {
			t.Fatal("lost encryption key did not fail closed")
		}
		if !apierrors.IsNotFound(api.Get(ctx, client.ObjectKeyFromObject(secret), &corev1.Secret{})) {
			t.Fatal("lost encryption key was replaced")
		}
	})

	t.Run("unowned resource cannot be adopted", func(t *testing.T) {
		c := fresh(t, "ownership")
		mustTest(t, api.Create(ctx, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: c.Name + "-web", Namespace: c.Namespace}, Spec: corev1.ServiceSpec{Ports: []corev1.ServicePort{{Port: 3000}}}}))
		_, err := reconciler.Reconcile(ctx, ctrl.Request{NamespacedName: client.ObjectKeyFromObject(c)})
		if err == nil {
			t.Fatal("unowned service adopted")
		}
	})

	t.Run("CRD validation and immutable database configuration", func(t *testing.T) {
		c := fresh(t, "validation")
		c.Spec.Postgres.Mode = "Managed"
		c.Spec.Postgres.Managed = &bayou.ManagedDatabaseSpec{Image: "postgres:18.4-alpine", Storage: "10Gi"}
		if api.Update(ctx, c) == nil {
			t.Fatal("contradictory database selection accepted")
		}
		get(t, c, c.Name, c.Namespace)
		c.Spec.Postgres.ExternalSecret = "another"
		if api.Update(ctx, c) == nil {
			t.Fatal("database switch accepted")
		}
		get(t, c, c.Name, c.Namespace)
		c.Spec.Engine.Autoscaling = &bayou.AutoscalingSpec{MinReplicas: 5, MaxReplicas: 2}
		if api.Update(ctx, c) == nil {
			t.Fatal("invalid autoscaler accepted")
		}
		get(t, c, c.Name, c.Namespace)
		c.Spec.PublicURL = "http://console.example.com"
		if api.Update(ctx, c) == nil {
			t.Fatal("plaintext credential transport accepted")
		}
	})

	t.Run("managed database readiness", func(t *testing.T) {
		mustTest(t, api.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "managed"}}))
		c := sample()
		c.Namespace = "managed"
		c.Spec.Ingress = &bayou.IngressSpec{ClassName: ptr("nginx"), TLSSecretName: "tls"}
		c.Spec.IngressCASecret = "ingress-ca"
		mustTest(t, api.Create(ctx, &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "ingress-ca", Namespace: c.Namespace}, Data: map[string][]byte{"ca.crt": []byte("public CA bundle mounted at runtime")}}))
		c.Spec.Postgres = bayou.DatabaseSpec{Mode: "Managed", Managed: &bayou.ManagedDatabaseSpec{Image: "postgres:18.4-alpine", Storage: "10Gi"}}
		c.Spec.ClickHouse = bayou.DatabaseSpec{Mode: "Managed", Managed: &bayou.ManagedDatabaseSpec{Image: "clickhouse/clickhouse-server:26.9.19.9-alpine", Storage: "20Gi"}}
		mustTest(t, api.Create(ctx, c))
		run(t, c)
		observeStopped(t, c)
		run(t, c)
		if c.Status.Phase != "DatabasesNotReady" {
			t.Fatalf("unexpected phase %s", c.Status.Phase)
		}
		for _, component := range []string{"postgres", "clickhouse"} {
			db := &appsv1.StatefulSet{}
			get(t, db, c.Name+"-"+component, c.Namespace)
			db.Status.ObservedGeneration = db.Generation
			db.Status.ReadyReplicas = 1
			db.Status.Replicas = 1
			mustTest(t, api.Status().Update(ctx, db))
		}
		run(t, c)
		if c.Status.Phase != "Migrating" {
			t.Fatal("ready managed databases did not allow initialization")
		}
	})

	t.Run("published examples satisfy admission", func(t *testing.T) {
		for _, name := range []string{"full", "external", "managed-postgres", "managed-clickhouse"} {
			data, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "examples", name+".yaml"))
			mustTest(t, err)
			c := &bayou.BayouCluster{}
			mustTest(t, yaml.UnmarshalStrict(data, c))
			c.Namespace = "example-" + name
			mustTest(t, api.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: c.Namespace}}))
			mustTest(t, api.Create(ctx, c))
		}
	})
}

func mustTest(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// Ensure tests cannot accidentally hang indefinitely on a broken local API server.
func TestMain(m *testing.M) {
	timer := time.AfterFunc(3*time.Minute, func() { panic("operator tests exceeded deadline") })
	defer timer.Stop()
	os.Exit(m.Run())
}
