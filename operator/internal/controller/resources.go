package controller

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	bayou "bayoudb/operator/api/v1alpha1"
	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"sigs.k8s.io/controller-runtime/pkg/client"
)

func ptr[T any](v T) *T { return &v }

func labels(c *bayou.BayouCluster, component string) map[string]string {
	return map[string]string{"app.kubernetes.io/name": "bayoudb", "app.kubernetes.io/instance": c.Name, "app.kubernetes.io/component": component}
}

func metadata(c *bayou.BayouCluster, component string) metav1.ObjectMeta {
	return metav1.ObjectMeta{
		Name:            c.Name + "-" + component,
		Namespace:       c.Namespace,
		Labels:          labels(c, component),
		OwnerReferences: []metav1.OwnerReference{{APIVersion: bayou.GroupVersion.String(), Kind: "BayouCluster", Name: c.Name, UID: c.UID, Controller: ptr(true), BlockOwnerDeletion: ptr(true)}},
	}
}

func secretName(c *bayou.BayouCluster) string {
	if c.Spec.DeploymentSecret != "" {
		return c.Spec.DeploymentSecret
	}
	return c.Name + "-credentials"
}

func env(name, value string) corev1.EnvVar { return corev1.EnvVar{Name: name, Value: value} }
func secretEnv(name, secret, key string) corev1.EnvVar {
	return corev1.EnvVar{Name: name, ValueFrom: &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: secret}, Key: key}}}
}

var deploymentKeys = []string{"BAYOU_ADMIN_USERNAME", "BAYOU_ADMIN_PASSWORD", "BAYOU_AUTH_SECRET", "BAYOU_STORAGE_ENCRYPTION_KEY", "BAYOU_ENGINE_SYNC_TOKEN", "BAYOU_VALIDATION_INGEST_TOKEN"}

func webEnv(c *bayou.BayouCluster) []corev1.EnvVar {
	values := []corev1.EnvVar{
		env("NODE_ENV", "production"),
		env("NEXT_TELEMETRY_DISABLED", "1"),
		env("BAYOU_PUBLIC_URL", c.Spec.PublicURL),
		env("BAYOU_PUBLIC_INGEST_URL", c.Spec.IngestURL+"/ingest"),
		env("BAYOU_VALIDATION_INGEST_URL", c.Spec.IngestURL+"/ingest/validation"),
		env("BAYOU_SIGNUP_ENABLED", fmt.Sprint(c.Spec.SignupEnabled)),
	}
	for _, key := range deploymentKeys {
		values = append(values, secretEnv(key, secretName(c), key))
	}
	pg := c.Spec.Postgres.ExternalSecret
	if c.Spec.Postgres.Mode == "Managed" {
		pg = secretName(c)
	}
	return append(values, secretEnv("DATABASE_URL", pg, "DATABASE_URL"))
}

func engineEnv(c *bayou.BayouCluster) []corev1.EnvVar {
	return []corev1.EnvVar{
		env("BAYOU_ENGINE_ADDR", "0.0.0.0:8080"),
		env("BAYOU_TRUSTED_TLS_PROXY", "true"),
		env("BAYOU_CONTROL_PLANE_URL", c.Spec.PublicURL),
		secretEnv("BAYOU_ENGINE_SYNC_TOKEN", secretName(c), "BAYOU_ENGINE_SYNC_TOKEN"),
		secretEnv("BAYOU_VALIDATION_INGEST_TOKEN", secretName(c), "BAYOU_VALIDATION_INGEST_TOKEN"),
	}
}

func resources(given corev1.ResourceRequirements, cpu, memory string) corev1.ResourceRequirements {
	result := *given.DeepCopy()
	if result.Requests == nil {
		result.Requests = corev1.ResourceList{}
	}
	for name, fallback := range map[corev1.ResourceName]string{corev1.ResourceCPU: cpu, corev1.ResourceMemory: memory} {
		if _, ok := result.Requests[name]; ok {
			continue
		}
		request := resource.MustParse(fallback)
		// A synthesized request must not exceed a user-supplied limit.
		if limit, ok := result.Limits[name]; ok && limit.Cmp(request) < 0 {
			request = limit.DeepCopy()
		}
		result.Requests[name] = request
	}
	return result
}

func probe(path string, port int32) *corev1.Probe {
	return &corev1.Probe{ProbeHandler: corev1.ProbeHandler{HTTPGet: &corev1.HTTPGetAction{Path: path, Port: intstr.FromInt32(port)}}, PeriodSeconds: 5, TimeoutSeconds: 3, FailureThreshold: 3}
}

func podSpec(c *bayou.BayouCluster, containers []corev1.Container) corev1.PodSpec {
	spec := corev1.PodSpec{
		ServiceAccountName:            c.Name + "-app",
		AutomountServiceAccountToken:  ptr(false),
		ImagePullSecrets:              c.Spec.ImagePullSecrets,
		NodeSelector:                  c.Spec.NodeSelector,
		Tolerations:                   c.Spec.Tolerations,
		TerminationGracePeriodSeconds: ptr(int64(120)),
		SecurityContext: &corev1.PodSecurityContext{
			RunAsNonRoot:   ptr(true),
			RunAsUser:      ptr(int64(10001)),
			RunAsGroup:     ptr(int64(10001)),
			FSGroup:        ptr(int64(10001)),
			SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
		},
		Containers: containers,
	}
	if c.Spec.IngressCASecret != "" {
		spec.Volumes = []corev1.Volume{
			{
				Name:         "ingress-ca",
				VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: c.Spec.IngressCASecret, Items: []corev1.KeyToPath{{Key: "ca.crt", Path: "ca.crt"}}}},
			},
		}
		for i := range spec.Containers {
			spec.Containers[i].VolumeMounts = append(spec.Containers[i].VolumeMounts, corev1.VolumeMount{Name: "ingress-ca", MountPath: "/etc/bayou/ingress-ca", ReadOnly: true})
			if spec.Containers[i].Name == "engine" {
				spec.Containers[i].Env = append(spec.Containers[i].Env, env("BAYOU_CONTROL_PLANE_CA_FILE", "/etc/bayou/ingress-ca/ca.crt"))
			} else {
				spec.Containers[i].Env = append(spec.Containers[i].Env, env("NODE_EXTRA_CA_CERTS", "/etc/bayou/ingress-ca/ca.crt"))
			}
		}
	}
	return spec
}

func restricted() *corev1.SecurityContext {
	return &corev1.SecurityContext{AllowPrivilegeEscalation: ptr(false), Capabilities: &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}}}
}

func workload(c *bayou.BayouCluster, component, checksum string, paused bool) *appsv1.Deployment {
	cfg, port, values, live, ready := c.Spec.Web, int32(3000), webEnv(c), "/api/health", "/api/ready"
	if component == "engine" {
		cfg, port, values, live, ready = c.Spec.Engine, 8080, engineEnv(c), "/health", "/ready"
	}
	replicas := ptr(cfg.Replicas)
	if cfg.Replicas == 0 {
		replicas = ptr(int32(1))
	}
	if cfg.Autoscaling != nil {
		replicas = nil
	}
	if paused {
		replicas = ptr(int32(0))
	}
	container := corev1.Container{
		Name:            component,
		Image:           cfg.Image,
		Env:             values,
		Ports:           []corev1.ContainerPort{{Name: "http", ContainerPort: port}},
		Resources:       resources(cfg.Resources, "250m", "512Mi"),
		SecurityContext: restricted(),
		LivenessProbe:   probe(live, port),
		ReadinessProbe:  probe(ready, port),
		StartupProbe:    probe(live, port),
	}
	container.StartupProbe.FailureThreshold = 60
	// Allow endpoint removal to propagate before the process starts draining.
	container.Lifecycle = &corev1.Lifecycle{PreStop: &corev1.LifecycleHandler{Sleep: &corev1.SleepAction{Seconds: 5}}}
	spec := podSpec(c, []corev1.Container{container})
	spec.TopologySpreadConstraints = []corev1.TopologySpreadConstraint{{MaxSkew: 1, TopologyKey: "kubernetes.io/hostname", WhenUnsatisfiable: corev1.ScheduleAnyway, LabelSelector: &metav1.LabelSelector{MatchLabels: labels(c, component)}}}
	return &appsv1.Deployment{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: metadata(c, component),
		Spec: appsv1.DeploymentSpec{
			Replicas: replicas,
			Selector: &metav1.LabelSelector{MatchLabels: labels(c, component)},
			Strategy: appsv1.DeploymentStrategy{
				Type:          appsv1.RollingUpdateDeploymentStrategyType,
				RollingUpdate: &appsv1.RollingUpdateDeployment{MaxUnavailable: ptr(intstr.FromInt(0)), MaxSurge: ptr(intstr.FromInt(1))},
			},
			Template: corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: labels(c, component), Annotations: map[string]string{"bayoudb.io/secret-checksum": checksum}}, Spec: spec},
		},
	}
}

func service(c *bayou.BayouCluster, component string, port int32) *corev1.Service {
	return &corev1.Service{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
		ObjectMeta: metadata(c, component),
		Spec:       corev1.ServiceSpec{Selector: labels(c, component), Ports: []corev1.ServicePort{{Name: "http", Port: port, TargetPort: intstr.FromInt32(port)}}},
	}
}

func hpa(c *bayou.BayouCluster, component string, cfg *bayou.AutoscalingSpec) *autoscalingv2.HorizontalPodAutoscaler {
	minimum, target := cfg.MinReplicas, cfg.TargetCPUUtilization
	if minimum == 0 {
		minimum = 1
	}
	if target == 0 {
		target = 70
	}
	return &autoscalingv2.HorizontalPodAutoscaler{
		TypeMeta:   metav1.TypeMeta{APIVersion: "autoscaling/v2", Kind: "HorizontalPodAutoscaler"},
		ObjectMeta: metadata(c, component),
		Spec: autoscalingv2.HorizontalPodAutoscalerSpec{
			ScaleTargetRef: autoscalingv2.CrossVersionObjectReference{APIVersion: "apps/v1", Kind: "Deployment", Name: c.Name + "-" + component},
			MinReplicas:    ptr(minimum),
			MaxReplicas:    cfg.MaxReplicas,
			Metrics: []autoscalingv2.MetricSpec{
				{
					Type:     autoscalingv2.ResourceMetricSourceType,
					Resource: &autoscalingv2.ResourceMetricSource{Name: corev1.ResourceCPU, Target: autoscalingv2.MetricTarget{Type: autoscalingv2.UtilizationMetricType, AverageUtilization: ptr(target)}},
				},
			},
			Behavior: &autoscalingv2.HorizontalPodAutoscalerBehavior{ScaleDown: &autoscalingv2.HPAScalingRules{StabilizationWindowSeconds: ptr(int32(300))}},
		},
	}
}

func pdb(c *bayou.BayouCluster, component string) *policyv1.PodDisruptionBudget {
	return &policyv1.PodDisruptionBudget{
		TypeMeta:   metav1.TypeMeta{APIVersion: "policy/v1", Kind: "PodDisruptionBudget"},
		ObjectMeta: metadata(c, component),
		Spec:       policyv1.PodDisruptionBudgetSpec{MaxUnavailable: ptr(intstr.FromInt(1)), Selector: &metav1.LabelSelector{MatchLabels: labels(c, component)}},
	}
}

func database(c *bayou.BayouCluster, component string, cfg bayou.DatabaseSpec) *appsv1.StatefulSet {
	port, mount, cpu, memory := int32(5432), "/var/lib/postgresql", "250m", "512Mi"
	values := []corev1.EnvVar{env("POSTGRES_USER", "bayoudb"), env("POSTGRES_DB", "bayoudb"), secretEnv("POSTGRES_PASSWORD", secretName(c), "POSTGRES_PASSWORD")}
	health := &corev1.Probe{ProbeHandler: corev1.ProbeHandler{Exec: &corev1.ExecAction{Command: []string{"pg_isready", "-U", "bayoudb", "-d", "bayoudb"}}}, PeriodSeconds: 5, TimeoutSeconds: 3}
	if component == "clickhouse" {
		port, mount, cpu, memory = 8123, "/var/lib/clickhouse", "500m", "2Gi"
		values = []corev1.EnvVar{
			env("CLICKHOUSE_USER", "bayoudb"),
			env("CLICKHOUSE_DB", "bayoudb"),
			env("CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT", "1"),
			secretEnv("CLICKHOUSE_PASSWORD", secretName(c), "CLICKHOUSE_PASSWORD"),
		}
		health = probe("/ping", port)
	}
	start := health.DeepCopy()
	start.FailureThreshold = 120
	container := corev1.Container{
		Name:           component,
		Image:          cfg.Managed.Image,
		Env:            values,
		Ports:          []corev1.ContainerPort{{Name: "database", ContainerPort: port}},
		VolumeMounts:   []corev1.VolumeMount{{Name: "data", MountPath: mount}},
		Resources:      resources(cfg.Managed.Resources, cpu, memory),
		ReadinessProbe: health,
		StartupProbe:   start,
	}
	spec := podSpec(c, []corev1.Container{container})
	// Official database entrypoints initialize permissions then drop privileges.
	spec.Volumes = nil
	spec.Containers[0].VolumeMounts = container.VolumeMounts
	spec.Containers[0].Env = container.Env
	spec.SecurityContext = &corev1.PodSecurityContext{SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault}}
	return &appsv1.StatefulSet{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSet"},
		ObjectMeta: metadata(c, component),
		Spec: appsv1.StatefulSetSpec{
			ServiceName:                          c.Name + "-" + component,
			Replicas:                             ptr(int32(1)),
			Selector:                             &metav1.LabelSelector{MatchLabels: labels(c, component)},
			PersistentVolumeClaimRetentionPolicy: &appsv1.StatefulSetPersistentVolumeClaimRetentionPolicy{WhenDeleted: appsv1.RetainPersistentVolumeClaimRetentionPolicyType, WhenScaled: appsv1.RetainPersistentVolumeClaimRetentionPolicyType},
			Template:                             corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: labels(c, component)}, Spec: spec},
			VolumeClaimTemplates: []corev1.PersistentVolumeClaim{
				{
					ObjectMeta: metav1.ObjectMeta{Name: "data"},
					Spec: corev1.PersistentVolumeClaimSpec{
						AccessModes:      []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
						StorageClassName: cfg.Managed.StorageClassName,
						Resources:        corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse(cfg.Managed.Storage)}},
					},
				},
			},
		},
	}
}

func migrationName(c *bayou.BayouCluster) string {
	digest := sha256.Sum256([]byte(c.Spec.Web.Image + "\x00" + c.Spec.MigrationRevision))
	return c.Name + "-init-" + hex.EncodeToString(digest[:])[:10]
}

func migration(c *bayou.BayouCluster) *batchv1.Job {
	values := webEnv(c)
	ch := c.Spec.ClickHouse.ExternalSecret
	if c.Spec.ClickHouse.Mode == "Managed" {
		values = append(values, env("CLICKHOUSE_URL", "http://"+c.Name+"-clickhouse:8123"), env("CLICKHOUSE_DB", "bayoudb"), env("CLICKHOUSE_USER", "bayoudb"), secretEnv("CLICKHOUSE_PASSWORD", secretName(c), "CLICKHOUSE_PASSWORD"))
	} else {
		for _, key := range []string{"CLICKHOUSE_URL", "CLICKHOUSE_DB", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"} {
			values = append(values, secretEnv(key, ch, key))
		}
	}
	container := corev1.Container{
		Name:            "initialize",
		Image:           c.Spec.Web.Image,
		Command:         []string{"node", "scripts/kubernetes-init.mjs"},
		Env:             values,
		SecurityContext: restricted(),
		Resources:       resources(corev1.ResourceRequirements{}, "250m", "512Mi"),
	}
	pod := podSpec(c, []corev1.Container{container})
	pod.RestartPolicy = corev1.RestartPolicyNever
	meta := metadata(c, "initialize")
	meta.Name = migrationName(c)
	return &batchv1.Job{
		TypeMeta:   metav1.TypeMeta{APIVersion: "batch/v1", Kind: "Job"},
		ObjectMeta: meta,
		Spec: batchv1.JobSpec{
			BackoffLimit:          ptr(int32(0)),
			ActiveDeadlineSeconds: ptr(int64(1800)),
			Template:              corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: labels(c, "initialize")}, Spec: pod},
		},
	}
}

func ingress(c *bayou.BayouCluster) *networkingv1.Ingress {
	web, _ := url.Parse(c.Spec.PublicURL)
	engine, _ := url.Parse(c.Spec.IngestURL)
	webHost, engineHost := strings.ToLower(web.Hostname()), strings.ToLower(engine.Hostname())
	pathType := networkingv1.PathTypePrefix
	rule := func(host, component string, port int32) networkingv1.IngressRule {
		return networkingv1.IngressRule{
			Host: host,
			IngressRuleValue: networkingv1.IngressRuleValue{
				HTTP: &networkingv1.HTTPIngressRuleValue{
					Paths: []networkingv1.HTTPIngressPath{
						{
							Path:     "/",
							PathType: &pathType,
							Backend:  networkingv1.IngressBackend{Service: &networkingv1.IngressServiceBackend{Name: c.Name + "-" + component, Port: networkingv1.ServiceBackendPort{Number: port}}},
						},
					},
				},
			},
		}
	}
	meta := metadata(c, "public")
	meta.Annotations = c.Spec.Ingress.Annotations
	return &networkingv1.Ingress{
		TypeMeta:   metav1.TypeMeta{APIVersion: "networking.k8s.io/v1", Kind: "Ingress"},
		ObjectMeta: meta,
		Spec: networkingv1.IngressSpec{
			IngressClassName: c.Spec.Ingress.ClassName,
			TLS:              []networkingv1.IngressTLS{{Hosts: []string{webHost, engineHost}, SecretName: c.Spec.Ingress.TLSSecretName}},
			Rules:            []networkingv1.IngressRule{rule(webHost, "web", 3000), rule(engineHost, "engine", 8080)},
		},
	}
}

func checksum(secrets ...*corev1.Secret) string {
	hash := sha256.New()
	for _, s := range secrets {
		if s != nil {
			data, _ := json.Marshal(s.Data)
			hash.Write(data)
		}
	}
	return hex.EncodeToString(hash.Sum(nil))
}

func staticResources(c *bayou.BayouCluster) []client.Object {
	objects := []client.Object{
		&corev1.ServiceAccount{TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "ServiceAccount"}, ObjectMeta: metadata(c, "app"), AutomountServiceAccountToken: ptr(false)},
		service(c, "web", 3000),
		service(c, "engine", 8080),
	}
	for _, db := range []struct {
		name string
		cfg  bayou.DatabaseSpec
		port int32
	}{{"postgres", c.Spec.Postgres, 5432}, {"clickhouse", c.Spec.ClickHouse, 8123}} {
		if db.cfg.Mode == "Managed" {
			objects = append(objects, service(c, db.name, db.port), database(c, db.name, db.cfg))
		}
	}
	if c.Spec.Ingress != nil {
		objects = append(objects, ingress(c))
	}
	return objects
}
