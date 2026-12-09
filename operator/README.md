# BayouDB operator

Installation and operations: [Kubernetes runbook](../docs/kubernetes.md).
Ownership and upgrade contracts: [architecture](../docs/architecture/kubernetes.md).

The controller is an independent Go 1.27.2 module. From this directory:

```sh
make generate   # DeepCopy implementations and structural CRD with CEL validation
make test       # resource, admission and reconciler properties; race detector and vet
make test-api   # downloads a disposable kube-apiserver + etcd; no Docker needed
make build
```

The property tests use Hegel's native Go runtime; see [test setup](../docs/testing.md).
`test-api` runs the live API suite separately (without rerunning the properties).
It exercises real server-side apply and CRD admission, HPA field ownership,
database selection, database readiness, migration quiescence (including terminating
pods), failure/retry, credential retention and loss, drift repair, and refusal to
adopt unrelated resources. It does not run kubelet, Deployments, Jobs, or database
containers; tests explicitly advance their status as those controllers would.
CI additionally builds the three container images. Full cluster acceptance still
requires an actual cluster, ingress/DNS/certificates, a storage provisioner, and
Metrics Server. See the runbook's smoke test.

Run locally against an explicitly selected development kubeconfig:

```sh
kubectl apply -f ../deploy/helm/bayoudb-operator/crds/
go run ./cmd --watch-namespace=bayou
```

Helm defaults to namespace-scoped RBAC. `watchAllNamespaces=true` installs a
ClusterRole; do not run overlapping controllers over the same namespace. Leader
election is always enabled and uses a Lease in the controller namespace. Secret
contents are read directly from the API, not cached; periodic reconciliation
detects external Secret rotation within 30 seconds while Ready.
