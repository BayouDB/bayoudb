package controller

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	bayou "bayoudb/operator/api/v1alpha1"
	"hegel.dev/go/hegel"
	"k8s.io/apiextensions-apiserver/pkg/apis/apiextensions"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	"k8s.io/apiextensions-apiserver/pkg/apiserver/schema"
	"k8s.io/apiextensions-apiserver/pkg/apiserver/schema/cel"
	"k8s.io/apiextensions-apiserver/pkg/apiserver/schema/defaulting"
	"k8s.io/apiextensions-apiserver/pkg/apiserver/validation"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/validation/field"
	celconfig "k8s.io/apiserver/pkg/apis/cel"
	"sigs.k8s.io/yaml"
)

type admissionSchema struct {
	structural *schema.Structural
	openAPI    validation.SchemaValidator
	cel        *cel.Validator
}

// Use the shipped CRD and Kubernetes' validators, not a second implementation
// of the schema. TestReconcileAPI separately exercises live admission and SSA.
func shippedAdmissionSchema(t *testing.T) admissionSchema {
	t.Helper()
	contents, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "helm", "bayoudb-operator", "crds", "bayoudb.io_bayouclusters.yaml"))
	mustTest(t, err)
	var crd apiextensionsv1.CustomResourceDefinition
	mustTest(t, yaml.UnmarshalStrict(contents, &crd))
	for _, version := range crd.Spec.Versions {
		if version.Name != bayou.GroupVersion.Version {
			continue
		}
		var props apiextensions.JSONSchemaProps
		mustTest(t, apiextensionsv1.Convert_v1_JSONSchemaProps_To_apiextensions_JSONSchemaProps(version.Schema.OpenAPIV3Schema, &props, nil))
		structural, err := schema.NewStructural(&props)
		mustTest(t, err)
		validator, _, err := validation.NewSchemaValidator(&props)
		mustTest(t, err)
		return admissionSchema{structural, validator, cel.NewValidator(structural, true, celconfig.PerCallLimit)}
	}
	t.Fatalf("CRD does not publish %s", bayou.GroupVersion.Version)
	return admissionSchema{}
}

func admissionObject(t *hegel.T, c *bayou.BayouCluster) map[string]any {
	obj, err := runtime.DefaultUnstructuredConverter.ToUnstructured(c)
	if err != nil {
		t.Fatalf("convert to admission object: %v", err)
	}
	return obj
}

func (s admissionSchema) validate(obj, previous map[string]any) field.ErrorList {
	defaulting.Default(obj, s.structural)
	root := field.NewPath("bayouCluster")
	var errs field.ErrorList
	var old any
	if previous == nil {
		errs = validation.ValidateCustomResource(root, obj, s.openAPI)
	} else {
		defaulting.Default(previous, s.structural)
		old = previous
		errs = validation.ValidateCustomResourceUpdate(root, obj, old, s.openAPI)
	}
	if len(errs) != 0 {
		return errs
	}
	errs, _ = s.cel.Validate(context.Background(), root, s.structural, obj, old, celconfig.RuntimeCELCostBudget)
	return errs
}

func TestAdmissionDefaultsMatchRenderedReplicaPolicy(t *testing.T) {
	admission := shippedAdmissionSchema(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		for _, cfg := range []*bayou.WorkloadSpec{&c.Spec.Web, &c.Spec.Engine} {
			if hegel.Draw(t, hegel.Booleans()) {
				cfg.Replicas = hegel.Draw(t, hegel.Integers(int32(1), int32(20)))
			}
			if hegel.Draw(t, hegel.Booleans()) {
				cfg.Autoscaling = &bayou.AutoscalingSpec{MaxReplicas: 10}
				if hegel.Draw(t, hegel.Booleans()) {
					cfg.Autoscaling.MinReplicas = hegel.Draw(t, hegel.Integers(int32(1), int32(10)))
					cfg.Autoscaling.TargetCPUUtilization = hegel.Draw(t, hegel.Integers(int32(1), int32(100)))
				}
			}
		}
		obj := admissionObject(t, c)
		if errs := admission.validate(obj, nil); len(errs) != 0 {
			t.Fatalf("valid resource rejected: %v", errs)
		}
		var admitted bayou.BayouCluster
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(obj, &admitted); err != nil {
			t.Fatalf("decode defaulted resource: %v", err)
		}
		if admitted.Spec.MigrationRevision != "1" || admitted.Spec.DeploymentSecret != "" || admitted.Spec.SignupEnabled {
			t.Fatalf("wrong cluster defaults: %+v", admitted.Spec)
		}
		for _, item := range []struct {
			component       string
			input, admitted bayou.WorkloadSpec
		}{{"web", c.Spec.Web, admitted.Spec.Web}, {"engine", c.Spec.Engine, admitted.Spec.Engine}} {
			if item.admitted.Replicas != max(1, item.input.Replicas) {
				t.Fatalf("%s: wrong replica default: %d (input %d)", item.component, item.admitted.Replicas, item.input.Replicas)
			}
			if item.input.Autoscaling == nil {
				if item.admitted.Autoscaling != nil {
					t.Fatalf("%s unexpectedly defaulted to autoscaling", item.component)
				}
				continue
			}
			in, got := item.input.Autoscaling, item.admitted.Autoscaling
			wantTarget := in.TargetCPUUtilization
			if wantTarget == 0 {
				wantTarget = 70
			}
			if got == nil || got.MinReplicas != max(1, in.MinReplicas) || got.MaxReplicas != in.MaxReplicas || got.TargetCPUUtilization != wantTarget {
				t.Fatalf("%s: wrong autoscaler defaults: %+v (input %+v)", item.component, got, in)
			}
		}
	})
}

func TestAdmissionDatabaseSelectionAndStorage(t *testing.T) {
	admission := shippedAdmissionSchema(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		mode := hegel.Draw(t, hegel.SampledFrom([]string{"Managed", "External", ""}))
		storage := strconv.Itoa(hegel.Draw(t, hegel.Integers(0, 1024))) + hegel.Draw(t, hegel.SampledFrom([]string{"Gi", "Ti", "G"}))
		if hegel.Draw(t, hegel.Booleans()) {
			storage = "0" + storage
		}
		shape := hegel.Draw(t, hegel.SampledFrom([]string{"managed", "external", "both", "neither"}))
		cfg := bayou.DatabaseSpec{Mode: mode}
		if shape == "managed" || shape == "both" {
			cfg.Managed = &bayou.ManagedDatabaseSpec{Image: "db:v1", Storage: storage}
		}
		if shape == "external" || shape == "both" {
			cfg.ExternalSecret = "external"
		}
		if hegel.Draw(t, hegel.Booleans()) {
			c.Spec.Postgres = cfg
		} else {
			c.Spec.ClickHouse = cfg
		}
		validStorage := storage[0] != '0' && (strings.HasSuffix(storage, "Gi") || strings.HasSuffix(storage, "Ti"))
		want := (mode == "Managed" && shape == "managed" && validStorage) || (mode == "External" && shape == "external")
		if errs := admission.validate(admissionObject(t, c), nil); (len(errs) == 0) != want {
			t.Fatalf("mode=%s shape=%s storage=%s: errors %v, want accepted=%t", mode, shape, storage, errs, want)
		}
	})
}

func TestAdmissionWorkloadBoundaries(t *testing.T) {
	admission := shippedAdmissionSchema(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		obj := admissionObject(t, c)
		spec := obj["spec"].(map[string]any)
		component := hegel.Draw(t, hegel.SampledFrom([]string{"web", "engine"}))
		cfg := spec[component].(map[string]any)
		replicas := hegel.Draw(t, hegel.Integers(int64(-1), int64(2)))
		minimum := hegel.Draw(t, hegel.Integers(int64(-1), int64(3)))
		maximum := hegel.Draw(t, hegel.Integers(int64(-1), int64(3)))
		cpu := hegel.Draw(t, hegel.SampledFrom([]int64{-1, 0, 1, 70, 99, 100, 101}))
		setReplicas := hegel.Draw(t, hegel.Booleans())
		if setReplicas {
			cfg["replicas"] = replicas
		}
		// Keep explicit zero distinct from omitted fields (the Go spec uses omitempty).
		autoscale := hegel.Draw(t, hegel.Booleans())
		if autoscale {
			cfg["autoscaling"] = map[string]any{"minReplicas": minimum, "maxReplicas": maximum, "targetCPUUtilization": cpu}
		}
		want := (!setReplicas || replicas >= 1) && (!autoscale || minimum >= 1 && maximum >= minimum && cpu >= 1 && cpu <= 100)
		if errs := admission.validate(obj, nil); (len(errs) == 0) != want {
			t.Fatalf("%s config %+v: errors %v, want accepted=%t", component, cfg, errs, want)
		}
	})
}

func TestAdmissionImmutableDestinationUpdates(t *testing.T) {
	admission := shippedAdmissionSchema(t)
	hegel.Test(t, func(t *hegel.T) {
		c := drawCluster(t)
		c.Spec.Postgres = drawDatabaseSpec(t, "postgres")
		c.Spec.ClickHouse = drawDatabaseSpec(t, "clickhouse")
		if hegel.Draw(t, hegel.Booleans()) {
			c.Spec.DeploymentSecret = "before"
		}
		old := admissionObject(t, c)
		change := hegel.Draw(t, hegel.SampledFrom([]string{"mutable release", "postgres", "clickhouse", "deploymentSecret"}))
		switch change {
		case "mutable release":
			c.Spec.Web.Image = "web:new"
			c.Spec.MigrationRevision = "2"
		case "deploymentSecret":
			c.Spec.DeploymentSecret = "after"
		default:
			cfg := &c.Spec.Postgres
			if change == "clickhouse" {
				cfg = &c.Spec.ClickHouse
			}
			if cfg.Managed == nil {
				cfg.ExternalSecret += "-other"
			} else if hegel.Draw(t, hegel.Booleans()) {
				cfg.Managed.StorageClassName = ptr("different")
			} else {
				cfg.Managed.Storage = "1001Gi"
			}
		}
		obj := admissionObject(t, c)
		if errs := admission.validate(runtime.DeepCopyJSON(obj), nil); len(errs) != 0 {
			t.Fatalf("updated object is invalid on create, so not a valid immutability probe: %v", errs)
		}
		want := change == "mutable release"
		if errs := admission.validate(obj, old); (len(errs) == 0) != want {
			t.Fatalf("update %s: errors %v, want accepted=%t", change, errs, want)
		}
	})
}

func TestAdmissionLimitsNameLength(t *testing.T) {
	admission := shippedAdmissionSchema(t)
	hegel.Test(t, func(t *hegel.T) {
		c := sample()
		size := hegel.Draw(t, hegel.OneOf(hegel.SampledFrom([]int{39, 40, 41}), hegel.Integers(1, 63)))
		c.Name = strings.Repeat("a", size)
		if errs := admission.validate(admissionObject(t, c), nil); (len(errs) == 0) != (size <= 40) {
			t.Fatalf("name length=%d: errors %v, want accepted=%t", size, errs, size <= 40)
		}
	})
}

func TestAdmissionRequiresBareHTTPSOrigins(t *testing.T) {
	admission := shippedAdmissionSchema(t)
	hegel.Test(t, func(t *hegel.T) {
		c := sample()
		host := "console-" + strconv.Itoa(hegel.Draw(t, hegel.Integers(0, 999_999))) + ".example"
		if hegel.Draw(t, hegel.Booleans()) {
			host = strings.ToUpper(host)
		}
		if hegel.Draw(t, hegel.Booleans()) {
			host += ":" + strconv.Itoa(hegel.Draw(t, hegel.Integers(1, 65535)))
		}
		origin := "https://" + host
		fault := hegel.Draw(t, hegel.SampledFrom([]string{"none", "missing", "http", "path", "query", "fragment"}))
		switch fault {
		case "missing":
			origin = ""
		case "http":
			origin = "http://" + host
		case "path":
			origin += "/"
		case "query":
			origin += "?"
		case "fragment":
			origin += "#"
		}
		if hegel.Draw(t, hegel.Booleans()) {
			c.Spec.PublicURL = origin
		} else {
			c.Spec.IngestURL = origin
		}
		want := fault == "none"
		if errs := admission.validate(admissionObject(t, c), nil); (len(errs) == 0) != want {
			t.Fatalf("origin=%q: errors %v, want accepted=%t", origin, errs, want)
		}
	})
}
