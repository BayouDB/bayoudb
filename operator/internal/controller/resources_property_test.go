package controller

import (
	"fmt"
	"math"
	"reflect"
	"strconv"
	"strings"
	"testing"

	bayou "bayoudb/operator/api/v1alpha1"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	"hegel.dev/go/hegel"
)

func drawCluster(t *hegel.T) *bayou.BayouCluster {
	c := sample()
	c.Name = "b" + hegel.Draw(t, hegel.Text().Alphabet("abcdefghijklmnopqrstuvwxyz0123456789").MaxSize(39))
	c.Namespace = "ns-" + c.Name
	c.UID = types.UID("uid-" + c.Name)
	c.Spec.PublicURL = "https://" + c.Name + ".console.example"
	c.Spec.IngestURL = "https://" + c.Name + ".ingest.example"
	return c
}

func drawDatabaseSpec(t *hegel.T, component string) bayou.DatabaseSpec {
	if !hegel.Draw(t, hegel.Booleans()) {
		return bayou.DatabaseSpec{Mode: "External", ExternalSecret: component + "-existing"}
	}
	var storageClass *string
	if hegel.Draw(t, hegel.Booleans()) {
		storageClass = ptr(hegel.Draw(t, hegel.SampledFrom([]string{"", "local", "provisioned"})))
	}
	return bayou.DatabaseSpec{Mode: "Managed", Managed: &bayou.ManagedDatabaseSpec{
		Image: component + ":v1", StorageClassName: storageClass,
		Storage: strconv.Itoa(hegel.Draw(t, hegel.Integers(1, 1000))) + hegel.Draw(t, hegel.SampledFrom([]string{"Gi", "Ti"})),
	}}
}

func TestStaticResourcesMatchDatabaseAndIngressSelection(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		c.Spec.Postgres = drawDatabaseSpec(t, "postgres")
		c.Spec.ClickHouse = drawDatabaseSpec(t, "clickhouse")
		if hegel.Draw(t, hegel.Booleans()) {
			c.Spec.Ingress = &bayou.IngressSpec{TLSSecretName: "tls"}
		}
		want := map[string]bool{"ServiceAccount/app": true, "Service/web": true, "Service/engine": true}
		for component, cfg := range map[string]bayou.DatabaseSpec{"postgres": c.Spec.Postgres, "clickhouse": c.Spec.ClickHouse} {
			if cfg.Mode == "Managed" {
				want["Service/"+component] = true
				want["StatefulSet/"+component] = true
			}
		}
		if c.Spec.Ingress != nil {
			want["Ingress/public"] = true
		}
		for _, obj := range staticResources(c) {
			component := obj.GetLabels()["app.kubernetes.io/component"]
			key := obj.GetObjectKind().GroupVersionKind().Kind + "/" + component
			if !want[key] {
				t.Fatalf("unexpected or duplicate resource %s", key)
			}
			delete(want, key)
			assertClusterOwnership(t, c, obj, c.Name+"-"+component)
			if sa, ok := obj.(*corev1.ServiceAccount); ok && !reflect.DeepEqual(sa.AutomountServiceAccountToken, ptr(false)) {
				t.Fatal("application service account should not automount a token")
			}
		}
		if len(want) != 0 {
			t.Fatalf("missing resources: %v", want)
		}
	})
}

func assertClusterOwnership(t *hegel.T, c *bayou.BayouCluster, obj metav1.Object, wantName string) {
	owner := metav1.GetControllerOf(obj)
	if obj.GetName() != wantName || obj.GetNamespace() != c.Namespace || len(obj.GetOwnerReferences()) != 1 ||
		owner == nil || owner.UID != c.UID || owner.Name != c.Name || owner.Kind != "BayouCluster" || owner.APIVersion != "bayoudb.io/v1alpha1" {
		t.Fatalf("wrong identity or controller for %T %s/%s: %+v", obj, obj.GetNamespace(), obj.GetName(), owner)
	}
}

func TestWorkloadReplicaOwnership(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		for _, item := range []struct {
			component string
			cfg       *bayou.WorkloadSpec
		}{{"web", &c.Spec.Web}, {"engine", &c.Spec.Engine}} {
			component, cfg := item.component, item.cfg
			cfg.Replicas = hegel.Draw(t, hegel.OneOf(hegel.Just(int32(0)), hegel.Integers(int32(1), int32(math.MaxInt32))))
			if hegel.Draw(t, hegel.Booleans()) {
				cfg.Autoscaling = &bayou.AutoscalingSpec{MaxReplicas: 5}
			}
			for _, paused := range []bool{false, true} {
				d := workload(c, component, "digest", paused)
				assertClusterOwnership(t, c, d, c.Name+"-"+component)
				var want *int32
				switch {
				case paused:
					want = ptr(int32(0))
				case cfg.Autoscaling == nil:
					want = ptr(max(1, cfg.Replicas))
				}
				if !reflect.DeepEqual(d.Spec.Replicas, want) {
					t.Fatalf("%s paused=%t: replicas=%v, want %v", component, paused, d.Spec.Replicas, want)
				}
			}
		}
	})
}

func TestWorkloadRoutingAndRolloutInputs(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		c.Spec.Web.Image = c.Name + "/web:release"
		c.Spec.Engine.Image = c.Name + "/engine:release"
		c.Spec.NodeSelector = map[string]string{"pool": c.Name}
		c.Spec.Tolerations = []corev1.Toleration{{Key: "dedicated", Value: c.Name}}
		c.Spec.ImagePullSecrets = []corev1.LocalObjectReference{{Name: c.Name + "-registry"}}
		digest := hegel.Draw(t, hegel.Text().MaxSize(48))
		for _, tc := range []struct {
			component, image, live, ready string
			port                          int32
		}{
			{"web", c.Spec.Web.Image, "/api/health", "/api/ready", 3000},
			{"engine", c.Spec.Engine.Image, "/health", "/ready", 8080},
		} {
			d := workload(c, tc.component, digest, false)
			balancer, disruption := service(c, tc.component, tc.port), pdb(c, tc.component)
			assertClusterOwnership(t, c, disruption, d.Name)
			pod := d.Spec.Template
			selection := map[string]string{"app.kubernetes.io/name": "bayoudb", "app.kubernetes.io/instance": c.Name, "app.kubernetes.io/component": tc.component}
			if !reflect.DeepEqual(selection, pod.Labels) || !reflect.DeepEqual(selection, balancer.Spec.Selector) ||
				!reflect.DeepEqual(selection, d.Spec.Selector.MatchLabels) || !reflect.DeepEqual(selection, disruption.Spec.Selector.MatchLabels) {
				t.Fatalf("%s selectors do not share the instance-specific pod labels", tc.component)
			}
			container := pod.Spec.Containers[0]
			if container.Image != tc.image || container.Ports[0].ContainerPort != tc.port ||
				balancer.Spec.Ports[0].Port != tc.port || balancer.Spec.Ports[0].TargetPort.IntValue() != int(tc.port) ||
				(balancer.Spec.Type != "" && balancer.Spec.Type != corev1.ServiceTypeClusterIP) {
				t.Fatalf("%s rendered the wrong image or internal port", tc.component)
			}
			if pod.Annotations["bayoudb.io/secret-checksum"] != digest || pod.Spec.ServiceAccountName != c.Name+"-app" ||
				!reflect.DeepEqual(pod.Spec.AutomountServiceAccountToken, ptr(false)) ||
				!reflect.DeepEqual(pod.Spec.NodeSelector, c.Spec.NodeSelector) || !reflect.DeepEqual(pod.Spec.Tolerations, c.Spec.Tolerations) ||
				!reflect.DeepEqual(pod.Spec.ImagePullSecrets, c.Spec.ImagePullSecrets) {
				t.Fatalf("%s lost pod configuration or rollout input", tc.component)
			}
			for _, p := range []struct {
				got  *corev1.Probe
				path string
			}{{container.LivenessProbe, tc.live}, {container.ReadinessProbe, tc.ready}, {container.StartupProbe, tc.live}} {
				if p.got == nil || p.got.HTTPGet == nil || p.got.HTTPGet.Path != p.path || p.got.HTTPGet.Port.IntValue() != int(tc.port) {
					t.Fatalf("%s probe did not check %s:%d", tc.component, p.path, tc.port)
				}
			}
		}
	})
}

func TestHPATargetAndDefaults(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		for _, component := range []string{"web", "engine"} {
			maxReplicas := hegel.Draw(t, hegel.Integers(int32(1), int32(math.MaxInt32)))
			minReplicas := hegel.Draw(t, hegel.Integers(int32(0), maxReplicas))
			cpu := hegel.Draw(t, hegel.Integers(int32(0), int32(100)))
			spec := hpa(c, component, &bayou.AutoscalingSpec{MinReplicas: minReplicas, MaxReplicas: maxReplicas, TargetCPUUtilization: cpu})
			assertClusterOwnership(t, c, spec, c.Name+"-"+component)
			if cpu == 0 {
				cpu = 70
			}
			want := autoscalingv2.CrossVersionObjectReference{APIVersion: "apps/v1", Kind: "Deployment", Name: c.Name + "-" + component}
			if spec.Spec.ScaleTargetRef != want || !reflect.DeepEqual(spec.Spec.MinReplicas, ptr(max(1, minReplicas))) || spec.Spec.MaxReplicas != maxReplicas {
				t.Fatalf("wrong HPA target or bounds: %+v", spec.Spec)
			}
			if len(spec.Spec.Metrics) != 1 || spec.Spec.Metrics[0].Type != autoscalingv2.ResourceMetricSourceType || spec.Spec.Metrics[0].Resource == nil {
				t.Fatal("HPA did not render one resource metric")
			}
			m := spec.Spec.Metrics[0].Resource
			if m.Name != corev1.ResourceCPU || m.Target.Type != autoscalingv2.UtilizationMetricType || !reflect.DeepEqual(m.Target.AverageUtilization, ptr(cpu)) ||
				!reflect.DeepEqual(spec.Spec.Behavior.ScaleDown.StabilizationWindowSeconds, ptr(int32(300))) {
				t.Fatalf("unexpected autoscaling CPU policy: %+v", m)
			}
		}
	})
}

func TestManagedDatabaseStorageAndRouting(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		c.Spec.IngressCASecret = "app-ca"
		for _, tc := range []struct {
			component, mount string
			port             int32
		}{{"postgres", "/var/lib/postgresql", 5432}, {"clickhouse", "/var/lib/clickhouse", 8123}} {
			cfg := drawDatabaseSpec(t, tc.component)
			if cfg.Managed == nil {
				continue
			}
			sts := database(c, tc.component, cfg)
			svc := service(c, tc.component, tc.port)
			pod := sts.Spec.Template.Spec
			container := pod.Containers[0]
			retention := sts.Spec.PersistentVolumeClaimRetentionPolicy
			if !reflect.DeepEqual(sts.Spec.Replicas, ptr(int32(1))) || retention == nil || retention.WhenDeleted != appsv1.RetainPersistentVolumeClaimRetentionPolicyType || retention.WhenScaled != appsv1.RetainPersistentVolumeClaimRetentionPolicyType {
				t.Fatalf("%s is not a retained single-replica database", tc.component)
			}
			if sts.Spec.ServiceName != svc.Name || !reflect.DeepEqual(svc.Spec.Selector, sts.Spec.Template.Labels) ||
				!reflect.DeepEqual(sts.Spec.Selector.MatchLabels, sts.Spec.Template.Labels) || container.Image != cfg.Managed.Image || container.Ports[0].ContainerPort != tc.port {
				t.Fatalf("%s database routing/image mismatch", tc.component)
			}
			if len(sts.Spec.VolumeClaimTemplates) != 1 || len(pod.Volumes) != 0 || len(container.VolumeMounts) != 1 {
				t.Fatalf("%s should mount only its data claim", tc.component)
			}
			claim, mount := sts.Spec.VolumeClaimTemplates[0], container.VolumeMounts[0]
			capacity := claim.Spec.Resources.Requests[corev1.ResourceStorage]
			if mount.Name != claim.Name || mount.MountPath != tc.mount || !reflect.DeepEqual(claim.Spec.AccessModes, []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce}) ||
				!reflect.DeepEqual(claim.Spec.StorageClassName, cfg.Managed.StorageClassName) || capacity.Cmp(resource.MustParse(cfg.Managed.Storage)) != 0 {
				t.Fatalf("%s storage mismatch: claim=%+v mount=%+v", tc.component, claim.Spec, mount)
			}
		}
	})
}

func TestIngressRoutesHTTPSHostsToInternalServices(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		hosts := []string{c.Name + ".console.example", c.Name + ".ingest.example"}
		c.Spec.Ingress = &bayou.IngressSpec{TLSSecretName: c.Name + "-tls"}
		if hegel.Draw(t, hegel.Booleans()) {
			c.Spec.Ingress.ClassName = ptr(c.Name)
		}
		c.Spec.Ingress.Annotations = map[string]string{"example.test/setting": c.Name}
		for _, origin := range []*string{&c.Spec.PublicURL, &c.Spec.IngestURL} {
			if hegel.Draw(t, hegel.Booleans()) {
				*origin = "https://" + strings.ToUpper(strings.TrimPrefix(*origin, "https://"))
			}
			if hegel.Draw(t, hegel.Booleans()) {
				*origin += ":443"
			}
		}
		routes := ingress(c)
		if len(routes.Spec.Rules) != 2 || len(routes.Spec.TLS) != 1 ||
			!reflect.DeepEqual(routes.Spec.TLS[0].Hosts, hosts) || routes.Spec.TLS[0].SecretName != c.Spec.Ingress.TLSSecretName ||
			!reflect.DeepEqual(routes.Spec.IngressClassName, c.Spec.Ingress.ClassName) || !reflect.DeepEqual(routes.Annotations, c.Spec.Ingress.Annotations) {
			t.Fatalf("wrong ingress configuration: %+v", routes.Spec)
		}
		for i, backend := range []struct {
			name string
			port int32
		}{{"web", 3000}, {"engine", 8080}} {
			rule := routes.Spec.Rules[i]
			if rule.Host != hosts[i] || rule.HTTP == nil || len(rule.HTTP.Paths) != 1 {
				t.Fatalf("wrong routing rule for %s: %+v", hosts[i], rule)
			}
			path := rule.HTTP.Paths[0]
			if path.Path != "/" || !reflect.DeepEqual(path.PathType, ptr(networkingv1.PathTypePrefix)) || path.Backend.Service == nil ||
				path.Backend.Service.Name != c.Name+"-"+backend.name || path.Backend.Service.Port.Number != backend.port {
				t.Fatalf("wrong ingress backend for %s: %+v", hosts[i], path)
			}
		}
	})
}

func TestResourcesDefaultWithoutExceedingLimits(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		in := corev1.ResourceRequirements{}
		for _, item := range []struct {
			name   corev1.ResourceName
			suffix string
		}{{corev1.ResourceCPU, "m"}, {corev1.ResourceMemory, "Mi"}} {
			upper := hegel.Draw(t, hegel.Integers(1, 1024))
			if hegel.Draw(t, hegel.Booleans()) {
				if in.Limits == nil {
					in.Limits = corev1.ResourceList{}
				}
				in.Limits[item.name] = resource.MustParse(fmt.Sprint(upper) + item.suffix)
			}
			if hegel.Draw(t, hegel.Booleans()) {
				if in.Requests == nil {
					in.Requests = corev1.ResourceList{}
				}
				in.Requests[item.name] = resource.MustParse(fmt.Sprint(hegel.Draw(t, hegel.Integers(1, upper))) + item.suffix)
			}
		}
		before := in.DeepCopy()
		out := resources(in, "250m", "512Mi")
		for name, fallback := range map[corev1.ResourceName]string{corev1.ResourceCPU: "250m", corev1.ResourceMemory: "512Mi"} {
			got := out.Requests[name]
			if explicit, ok := in.Requests[name]; ok {
				if got.Cmp(explicit) != 0 {
					t.Fatalf("%s request changed: %s != %s", name, got.String(), explicit.String())
				}
			} else {
				want := resource.MustParse(fallback)
				if limit, ok := in.Limits[name]; ok && want.Cmp(limit) > 0 {
					want = limit
				}
				if got.Cmp(want) != 0 {
					t.Fatalf("defaulted %s request = %s, want %s", name, got.String(), want.String())
				}
			}
		}
		if !reflect.DeepEqual(in.Limits, out.Limits) {
			t.Fatal("resource limits changed")
		}
		out.Requests[corev1.ResourceCPU] = resource.MustParse("99")
		if out.Limits != nil {
			delete(out.Limits, corev1.ResourceCPU)
			delete(out.Limits, corev1.ResourceMemory)
		}
		if !reflect.DeepEqual(before, &in) {
			t.Fatal("resource rendering mutated or aliased caller maps")
		}
	})
}

func envByName(t *hegel.T, values []corev1.EnvVar) map[string]corev1.EnvVar {
	out := make(map[string]corev1.EnvVar, len(values))
	for _, v := range values {
		if _, duplicate := out[v.Name]; duplicate {
			t.Fatalf("duplicate environment key %s", v.Name)
		}
		out[v.Name] = v
	}
	return out
}

func checkSecretEnv(t *hegel.T, values map[string]corev1.EnvVar, key, secret string) {
	got := values[key]
	if got.Value != "" || got.ValueFrom == nil || got.ValueFrom.SecretKeyRef == nil || got.ValueFrom.SecretKeyRef.Name != secret || got.ValueFrom.SecretKeyRef.Key != key {
		t.Fatalf("%s should reference Secret %s/%s", key, secret, key)
	}
}

func TestMigrationJobAndWorkloadsUseRoleSpecificCredentials(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		c.Spec.Postgres = drawDatabaseSpec(t, "postgres")
		c.Spec.ClickHouse = drawDatabaseSpec(t, "clickhouse")
		c.Spec.SignupEnabled = hegel.Draw(t, hegel.Booleans())
		deploySecret := c.Name + "-credentials"
		if hegel.Draw(t, hegel.Booleans()) {
			deploySecret = "supplied"
			c.Spec.DeploymentSecret = deploySecret
		}
		pgSecret := c.Spec.Postgres.ExternalSecret
		if c.Spec.Postgres.Managed != nil {
			pgSecret = deploySecret
		}
		job := migration(c)
		assertClusterOwnership(t, c, job, migrationName(c))
		init := job.Spec.Template.Spec.Containers[0]
		if init.Image != c.Spec.Web.Image || !reflect.DeepEqual(init.Command, []string{"node", "scripts/kubernetes-init.mjs"}) || job.Spec.Template.Spec.RestartPolicy != corev1.RestartPolicyNever || !reflect.DeepEqual(job.Spec.BackoffLimit, ptr(int32(0))) {
			t.Fatal("migration Job must run once in the configured web image")
		}
		initEnv := envByName(t, init.Env)
		web := envByName(t, workload(c, "web", "", false).Spec.Template.Spec.Containers[0].Env)
		for key, value := range web {
			if !reflect.DeepEqual(initEnv[key], value) {
				t.Fatalf("job and web disagree on %s", key)
			}
			if strings.HasPrefix(key, "CLICKHOUSE_") {
				t.Fatalf("web receives bootstrap-only credential %s", key)
			}
		}
		checkSecretEnv(t, web, "DATABASE_URL", pgSecret)
		for _, key := range []string{"BAYOU_ADMIN_USERNAME", "BAYOU_ADMIN_PASSWORD", "BAYOU_AUTH_SECRET", "BAYOU_STORAGE_ENCRYPTION_KEY", "BAYOU_ENGINE_SYNC_TOKEN", "BAYOU_VALIDATION_INGEST_TOKEN"} {
			checkSecretEnv(t, web, key, deploySecret)
		}
		if web["BAYOU_SIGNUP_ENABLED"].Value != strconv.FormatBool(c.Spec.SignupEnabled) || web["BAYOU_PUBLIC_URL"].Value != c.Spec.PublicURL || web["BAYOU_PUBLIC_INGEST_URL"].Value != c.Spec.IngestURL+"/ingest" || web["BAYOU_VALIDATION_INGEST_URL"].Value != c.Spec.IngestURL+"/ingest/validation" {
			t.Fatal("web received the wrong flags or HTTPS endpoints")
		}
		if c.Spec.ClickHouse.Managed != nil {
			if initEnv["CLICKHOUSE_URL"].Value != "http://"+c.Name+"-clickhouse:8123" || initEnv["CLICKHOUSE_DB"].Value != "bayoudb" || initEnv["CLICKHOUSE_USER"].Value != "bayoudb" {
				t.Fatal("wrong bundled ClickHouse connection")
			}
			checkSecretEnv(t, initEnv, "CLICKHOUSE_PASSWORD", deploySecret)
		} else {
			for _, key := range []string{"CLICKHOUSE_URL", "CLICKHOUSE_DB", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"} {
				checkSecretEnv(t, initEnv, key, c.Spec.ClickHouse.ExternalSecret)
			}
		}
		engine := envByName(t, workload(c, "engine", "", false).Spec.Template.Spec.Containers[0].Env)
		if engine["BAYOU_CONTROL_PLANE_URL"].Value != c.Spec.PublicURL {
			t.Fatal("engine has wrong console origin")
		}
		for key, value := range engine {
			if value.ValueFrom != nil && key != "BAYOU_ENGINE_SYNC_TOKEN" && key != "BAYOU_VALIDATION_INGEST_TOKEN" {
				t.Fatalf("unexpected engine Secret reference %s", key)
			}
		}
		for _, key := range []string{"BAYOU_ENGINE_SYNC_TOKEN", "BAYOU_VALIDATION_INGEST_TOKEN"} {
			checkSecretEnv(t, engine, key, deploySecret)
		}
	})
}

func TestMigrationIdentityDependsOnWebReleaseAndRevision(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		release := hegel.Draw(t, hegel.Integers(1, math.MaxInt32-1))
		c.Spec.Web.Image = fmt.Sprintf("web:v%d", release)
		c.Spec.MigrationRevision = hegel.Draw(t, hegel.Text().MinSize(1).MaxSize(32))
		name := migration(c).Name
		c.Spec.Engine.Image = fmt.Sprintf("engine:v%d", release+1)
		c.Spec.Engine.Replicas = int32(release)
		c.Spec.IngressCASecret = "new-ca"
		if migration(c.DeepCopy()).Name != name {
			t.Fatal("non-migration rollout inputs replaced the receipt")
		}
		updated := c.DeepCopy()
		updated.Spec.Web.Image = fmt.Sprintf("web:v%d", release+1)
		if migration(updated).Name == name {
			t.Fatal("web release reused previous migration receipt")
		}
		c.Spec.MigrationRevision += "-advance"
		if migration(c).Name == name {
			t.Fatal("migration revision reused previous migration receipt")
		}
	})
}

func TestChecksumTracksSecretDataNotMetadata(t *testing.T) {
	hegel.Test(t, func(t *hegel.T) {
		input := hegel.Draw(t, hegel.Binary(0, 64))
		original := &corev1.Secret{Data: map[string][]byte{"token": input, "other": []byte("fixed")}}
		copy := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{ResourceVersion: "99"}, Data: map[string][]byte{"other": []byte("fixed"), "token": input}}
		before := checksum(original)
		if checksum(nil, copy, nil) != before {
			t.Fatal("unchanged Secret data produced a different rollout checksum")
		}
		copy.Data["token"] = append(append([]byte(nil), input...), 0)
		if checksum(copy) == before {
			t.Fatal("updated Secret data did not change rollout checksum")
		}
	})
}
