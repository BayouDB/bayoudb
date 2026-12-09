CONTROLLER_GEN_VERSION := v0.22.0
ENVTEST_TOOL_VERSION := v0.25.3-0.20261012174806-32759fab3119
ENVTEST_K8S_VERSION ?= 1.35.0

.PHONY: generate test test-api build
generate:
	go run sigs.k8s.io/controller-tools/cmd/controller-gen@$(CONTROLLER_GEN_VERSION) object paths=./api/...
	go run sigs.k8s.io/controller-tools/cmd/controller-gen@$(CONTROLLER_GEN_VERSION) crd paths=./api/... output:crd:artifacts:config=../deploy/helm/bayoudb-operator/crds

test:
	go test -race -count=1 ./...
	go vet ./...

test-api:
	assets="$$(go run sigs.k8s.io/controller-runtime/tools/setup-envtest@$(ENVTEST_TOOL_VERSION) use -p path $(ENVTEST_K8S_VERSION))" && \
		test -n "$$assets" && KUBEBUILDER_ASSETS="$$assets" go test -race ./internal/controller -run '^TestReconcileAPI$$' -count=1

build:
	go build -o /tmp/bayoudb-operator ./cmd
