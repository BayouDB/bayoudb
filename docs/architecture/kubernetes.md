# Kubernetes deployment ownership

The namespaced `BayouCluster` API (`bayoudb.io/v1alpha1`) deploys independent web
and engine Deployments. Postgres and ClickHouse each select either an external
Secret or a bundled single-replica StatefulSet with persistent storage. The
bundled databases are evaluation installations, without replication, automated
backup, failover, or database autoscaling. Production can use existing services
or database operators without Bayou taking ownership of their lifecycle.

The controller is a separate Go module under `operator/`, using Kubernetes
controller-runtime, leader election, scoped namespace watches, owner references,
server-side apply, and status conditions. Helm installs the controller and CRD;
application instances are separate custom resources. Application images are
explicit inputs, allowing private registries and offline clusters.

## Configuration and secrets

Database mode, external Secret names, storage class/capacity, and the deployment
Secret reference are immutable. Switching a destination is a migration project,
not an edit that can silently connect an existing catalog to different metrics.
External Secrets are read, never modified or owned. ClickHouse bootstrap only
seeds an absent binding; subsequent credential edits use Settings, as specified
in [storage connections](storage-connections.md).

Absent an explicit deployment Secret, the controller generates stable credentials
once. Generated Secrets and StatefulSet PVCs survive custom resource deletion.
Deleting a Secret is never a rotation mechanism: back up the storage encryption
key with Postgres or saved ClickHouse credentials become unreadable. A retained
Secret can be reused by recreating the same instance name in the same namespace.

A cluster name must start with a lowercase letter and be a DNS label so it can
prefix the generated Service names. Public console and ingestion origins require
HTTPS and distinct hostnames (compared without case). An optional Ingress routes
both hosts using a user-provided TLS Secret. Engines poll the console HTTPS origin
and web calls the ingestion HTTPS origin, preserving the authenticated transport
contracts without plaintext cluster-network exceptions. These origins must resolve
and be reachable from the application pods (including ingress hairpin routing).
`ingressCASecret` optionally mounts a PEM `ca.crt` bundle, extending Node's roots
and the engine's control-plane HTTP client roots without disabling certificate or
hostname verification. It does not change the Rust ClickHouse client's trust;
external ClickHouse TLS must use its supported roots. Plain HTTP Services are ClusterIP only;
the cluster network and ingress are a trusted private boundary.

## Initialization and upgrades

A content-addressed Job in the web image runs Postgres migrations, auth bootstrap,
seed-only ClickHouse bootstrap, then the existing offline storage migration. A
change to the web image or explicit migration revision creates a new gate. Before
that Job can run, both application Deployments are scaled to zero, HPAs removed,
and all application pods (including terminating pods) must disappear. Failed Jobs
keep the applications stopped and report `MigrationFailed`; after correcting the
cause, delete the failed Job to retry. Completed Jobs are retained as migration
receipts; deleting one deliberately repeats the idempotent migration workflow.
A rollback to a completed receipt still waits for other active initialization
Jobs and nonterminal initialization pods before resuming the applications.
Database health gates Job creation. External database reachability is checked by
the Job itself. No historical destructive ClickHouse SQL chain is replayed.

The same gate covers managed and external databases. The supplied database
credentials need provisioning/migration privileges, including creating the
restricted Postgres tenant role. External destinations must be dedicated to this
instance. The operator never discovers or migrates unrelated database services.

## Scaling and availability

Web and engine independently select fixed replicas or CPU-based autoscaling/v2
HPAs. CPU requests are always supplied, and synthesized CPU and memory requests
are capped by explicit limits. Application readiness waits for available updated
replicas; old replicas cannot stand in for the current rollout. The controller omits Deployment replicas
while an HPA owns scaling, and reinstates explicit replicas when autoscaling is
disabled. A Metrics Server is required. Databases never receive HPAs. This follows
the [Kubernetes HPA contract](https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/).

An engine readiness endpoint checks that the initial snapshot and storage revision
have been verified; `/health` remains process liveness. Existing verified storage
does not become unready on a transient database outage. SIGTERM stops accepting
requests and drains in-flight HTTP work within the pod termination grace period.
Long backfills remain subject to the existing interrupted-job semantics. Sampling
quotas are process-local and total sampling can increase with replica count.

Bundled ClickHouse keeps Bayou's existing acknowledged async inserts and schema.
Per `insert-async-small-batches` and `decision-ingestion-strategy` (**official**),
waiting for async flush preserves write acknowledgement; the operator introduces
no insert-setting overrides. The single-node evaluation boundary is a **derived**
product decision, not a recommendation to horizontally scale plain MergeTree
servers. See [ClickHouse async inserts](https://clickhouse.com/docs/optimize/asynchronous-inserts).
