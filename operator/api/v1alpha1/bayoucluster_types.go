package v1alpha1

import (
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:shortName=bayou
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="size(self.metadata.name) <= 40",message="name must be at most 40 characters"
type BayouCluster struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	Spec              BayouClusterSpec   `json:"spec"`
	Status            BayouClusterStatus `json:"status,omitempty"`
}

type BayouClusterSpec struct {
	// PublicURL is the console HTTPS origin, reachable from engine pods.
	// +kubebuilder:validation:Pattern=`^https://[a-zA-Z0-9.-]+(:[0-9]+)?$`
	PublicURL string `json:"publicURL"`
	// IngestURL is the ingestion HTTPS origin; /ingest is appended by the operator.
	// +kubebuilder:validation:Pattern=`^https://[a-zA-Z0-9.-]+(:[0-9]+)?$`
	IngestURL string `json:"ingestURL"`
	// DeploymentSecret contains the BAYOU_* deployment keys. Empty generates a retained Secret.
	// +kubebuilder:default=""
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="deploymentSecret is immutable"
	DeploymentSecret string `json:"deploymentSecret,omitempty"`
	// MigrationRevision explicitly re-runs offline initialization, e.g. with a new release.
	// +kubebuilder:default="1"
	// +kubebuilder:validation:MinLength=1
	MigrationRevision string       `json:"migrationRevision,omitempty"`
	Postgres          DatabaseSpec `json:"postgres"`
	ClickHouse        DatabaseSpec `json:"clickhouse"`
	Web               WorkloadSpec `json:"web"`
	Engine            WorkloadSpec `json:"engine"`
	Ingress           *IngressSpec `json:"ingress,omitempty"`
	// IngressCASecret optionally contains ca.crt for private HTTPS ingress roots.
	// It affects app-to-app HTTPS; external ClickHouse TLS retains its client trust policy.
	IngressCASecret  string                        `json:"ingressCASecret,omitempty"`
	ImagePullSecrets []corev1.LocalObjectReference `json:"imagePullSecrets,omitempty"`
	NodeSelector     map[string]string             `json:"nodeSelector,omitempty"`
	Tolerations      []corev1.Toleration           `json:"tolerations,omitempty"`
	// +kubebuilder:default=false
	SignupEnabled bool `json:"signupEnabled,omitempty"`
}

// DatabaseSpec selects one lifecycle owner independently for each database.
// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="database configuration is immutable; use a new instance for destination changes"
// +kubebuilder:validation:XValidation:rule="(self.mode == 'Managed' && has(self.managed) && !has(self.externalSecret)) || (self.mode == 'External' && has(self.externalSecret) && !has(self.managed))",message="select managed configuration OR externalSecret matching mode"
type DatabaseSpec struct {
	// +kubebuilder:validation:Enum=Managed;External
	Mode string `json:"mode"`
	// ExternalSecret has DATABASE_URL (Postgres), or CLICKHOUSE_URL/DB/USER/PASSWORD.
	// +kubebuilder:validation:MinLength=1
	ExternalSecret string               `json:"externalSecret,omitempty"`
	Managed        *ManagedDatabaseSpec `json:"managed,omitempty"`
}

type ManagedDatabaseSpec struct {
	// Pin an image compatible with the current application schema.
	// +kubebuilder:validation:MinLength=1
	Image string `json:"image"`
	// +kubebuilder:validation:Pattern=`^[1-9][0-9]*(Gi|Ti)$`
	Storage          string                      `json:"storage"`
	StorageClassName *string                     `json:"storageClassName,omitempty"`
	Resources        corev1.ResourceRequirements `json:"resources,omitempty"`
}

type WorkloadSpec struct {
	// Use a release tag or digest, never a mutable tag for upgrades.
	// +kubebuilder:validation:MinLength=1
	Image string `json:"image"`
	// +kubebuilder:default=1
	// +kubebuilder:validation:Minimum=1
	Replicas    int32                       `json:"replicas,omitempty"`
	Resources   corev1.ResourceRequirements `json:"resources,omitempty"`
	Autoscaling *AutoscalingSpec            `json:"autoscaling,omitempty"`
}

// +kubebuilder:validation:XValidation:rule="self.maxReplicas >= self.minReplicas",message="maxReplicas must be at least minReplicas"
type AutoscalingSpec struct {
	// +kubebuilder:default=1
	// +kubebuilder:validation:Minimum=1
	MinReplicas int32 `json:"minReplicas,omitempty"`
	// +kubebuilder:validation:Minimum=1
	MaxReplicas int32 `json:"maxReplicas"`
	// +kubebuilder:default=70
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=100
	TargetCPUUtilization int32 `json:"targetCPUUtilization,omitempty"`
}

type IngressSpec struct {
	ClassName *string `json:"className,omitempty"`
	// +kubebuilder:validation:MinLength=1
	TLSSecretName string            `json:"tlsSecretName"`
	Annotations   map[string]string `json:"annotations,omitempty"`
}

type BayouClusterStatus struct {
	ObservedGeneration int64  `json:"observedGeneration,omitempty"`
	Phase              string `json:"phase,omitempty"`
	MigrationJob       string `json:"migrationJob,omitempty"`
	DeploymentSecret   string `json:"deploymentSecret,omitempty"`
	// +listType=map
	// +listMapKey=type
	Conditions []metav1.Condition `json:"conditions,omitempty"`
}

// +kubebuilder:object:root=true
type BayouClusterList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []BayouCluster `json:"items"`
}
