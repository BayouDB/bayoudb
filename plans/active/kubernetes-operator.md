# Kubernetes operator

## Goal and scope
Easy private-cluster installation with independent bundled/external Postgres and
ClickHouse choices, separate web/engine scaling, and a safe initialization gate.
Design: `docs/architecture/kubernetes.md`.

## Current state
The initial v1alpha1 operator is implemented under `operator/`, with a Helm chart
and four topology examples under `deploy/`. Web/engine image definitions are in
`docker/`; installation and operational contracts are in `docs/kubernetes.md` and
`docs/architecture/kubernetes.md`. Database selection is independent and immutable;
initialization is gated on fully stopped application pods. Generated credentials
and database PVCs are retained. Web and engine independently support CPU HPAs.

## Remaining work
- Run the added container build CI job (local Docker access is unavailable).
- Run the documented smoke test on a real disposable cluster: ingress/DNS/TLS,
  storage provisioner, actual Jobs/Deployments, and HPA scale up/down under load.
- Publish versioned images/chart after that acceptance; no artifacts are published.

## Verified state and constraints
- Envtest passes on Kubernetes 1.30.0 and 1.35.0 with the Go race detector; Go vet
  and the operator build pass. Examples satisfy admission and Helm lint/render pass.
- The exact initialization command passed on isolated real Postgres/ClickHouse,
  including partial failure, recovery and repeat without changing storage identity.
- Engine unit tests/clippy and web typecheck/lint/Node tests/build pass. Manual
  binary checks verify private-CA snapshot HTTPS, SIGTERM draining, and web probes
  against both a real and stalled database.
- Never autoscale databases or mutate external database resources.
- Offline migrations require both application workloads fully stopped.
- Preserve authenticated HTTPS snapshot transport and seed-only storage binding.
- Docker daemon and host k3s kubeconfig are inaccessible to this user; do not
  modify host permissions. API-server tests can run independently via envtest.
