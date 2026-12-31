# Deploying BayouDB on Kubernetes

Bayou's operator deploys the web console/API and Rust engine, with an independent
choice of bundled or external Postgres and ClickHouse.

The operator exposes HTTP ingestion. [gRPC producers](grpc.md) require a separate HTTP/2 route, a reachable private engine listener and TLS termination. Keep the engine HTTP endpoint for probes.

| Deployment | Example |
| --- | --- |
| Everything bundled for evaluation | [`full.yaml`](../deploy/examples/full.yaml) |
| Web + engine, both databases external | [`external.yaml`](../deploy/examples/external.yaml) |
| Web + engine + Postgres, external ClickHouse | [`managed-postgres.yaml`](../deploy/examples/managed-postgres.yaml) |
| Web + engine + ClickHouse, external Postgres | [`managed-clickhouse.yaml`](../deploy/examples/managed-clickhouse.yaml) |

Bundled databases are persistent **single-node evaluation services**. Production
database replication, failover, backup/restore, and database upgrades belong to
your existing database platform or specialist database operator. Application pods
can autoscale in every mode. No operator resources are created for external databases.

## Prerequisites and images

Use Kubernetes 1.30+, Helm, an ingress controller, a default StorageClass (or an
explicit `storageClassName` in each managed database), and Metrics Server when
enabling autoscaling. Application pods must reach both HTTPS origins through your
ingress and DNS. Configure your network policies accordingly. Use a TLS certificate
covering both hostnames; no plaintext credential transport exception is enabled.

Installing the CRD requires cluster-level permission. The controller itself uses
namespace-scoped permissions by default. Private registry credentials are supplied
through Helm's `imagePullSecrets` for the operator and `spec.imagePullSecrets` for
the application and bundled database pods.

Images are built from this repository; there is no published Bayou image release
or Helm repository yet. Build and push to a registry your cluster can access:

```sh
docker build -f operator/Dockerfile -t registry.example.com/bayou-operator:0.1.0 .
docker build -f docker/Dockerfile.web -t registry.example.com/bayou-web:0.1.0 .
docker build -f docker/Dockerfile.engine -t registry.example.com/bayou-engine:0.1.0 .
docker push registry.example.com/bayou-operator:0.1.0
docker push registry.example.com/bayou-web:0.1.0
docker push registry.example.com/bayou-engine:0.1.0
```

Use unique release tags or digests for application images. A mutable tag does not
trigger initialization or a rollout. For offline clusters, mirror the database
images too and set their `managed.image` values. Build each image for your nodes'
architecture; native Zen binaries are platform-specific.

## Install

```sh
helm upgrade --install bayou-operator deploy/helm/bayoudb-operator \
  --namespace bayou --create-namespace \
  --set image.repository=registry.example.com/bayou-operator \
  --set image.tag=0.1.0
kubectl -n bayou create secret tls bayou-tls --cert=fullchain.crt --key=tls.key
```

Copy the example matching your topology. Set your image names, HTTPS origins,
ingress class/TLS Secret, storage class/capacity, and replica policy. Then apply:

```sh
kubectl apply -f my-bayou.yaml
kubectl -n bayou get bayou,pods,jobs,pvc -w
kubectl -n bayou wait --for=condition=Ready bayoucluster/bayou --timeout=15m
```

The operator's default watch and permissions cover the `bayou` namespace only.
Install another release in another namespace for isolation, or explicitly set
`watchAllNamespaces=true`. Instances must live in a watched namespace. Omit
`spec.ingress` if your platform supplies routing to `bayou-web:3000` and
`bayou-engine:8080`; both HTTPS origins still need to work from inside the cluster.
Ingress request limits must admit producer bodies up to 16 MiB, and upstream
timeouts must allow ClickHouse acknowledgements. Controller-specific settings go
under `spec.ingress.annotations` (for ingress-nginx, e.g.
`nginx.ingress.kubernetes.io/proxy-body-size: "16m"`).

For private ingress PKI, create a Secret with a PEM CA bundle and set
`spec.ingressCASecret: bayou-ingress-ca`:

```sh
kubectl -n bayou create secret generic bayou-ingress-ca --from-file=ca.crt=private-ca.crt
```

This extends trust for engine → console and web → engine HTTPS. It does not
disable hostname verification or extend the Rust ClickHouse client's trust roots;
external ClickHouse TLS must use roots supported by that client.

## External database credentials

Create these only for databases selected as `External`. Use your secret manager
to materialize namespace-local Secrets with the following keys:

| Secret | Required keys |
| --- | --- |
| `bayou-postgres` | `DATABASE_URL` (Postgres URI, including your TLS settings) |
| `bayou-clickhouse` | `CLICKHOUSE_URL`, `CLICKHOUSE_DB`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` |

ClickHouse URL is an HTTP(S) origin without embedded credentials, path, query, or
fragment. Its database may be created during initialization. Provide dedicated
destinations and credentials with migration/provisioning privileges; Postgres
migrations create and grant the `bayou_tenant` role. The Job applies the same
schema used by local installs. Bayou does not adopt existing database workloads.

The external ClickHouse Secret seeds the saved connection once. Later credential
changes use **Settings → Storage** so the connection revision reaches every engine.
Changing the bootstrap Secret does not overwrite Settings. A Postgres credential
rotation in the same database rolls web pods after reconciliation. Changing the
destination behind an external Secret is unsupported; provision a new instance
and plan data migration. Database mode, Secret reference, and managed database
configuration are immutable in this API.

## Deployment credentials and backups

By default, the operator creates the immutable `bayou-credentials` Secret once.
Retrieve the generated administrator password locally:

```sh
kubectl -n bayou get secret bayou-credentials -o jsonpath='{.data.BAYOU_ADMIN_PASSWORD}' | base64 -d
```

The username is `admin`; signup is disabled unless `spec.signupEnabled: true`.
Keep the entire deployment Secret with your database backups, especially
`BAYOU_STORAGE_ENCRYPTION_KEY`. Losing this key makes stored passwords unreadable.
The operator refuses to regenerate missing credentials in an existing installation.

Alternatively set immutable `spec.deploymentSecret` to your own Secret containing
`BAYOU_ADMIN_USERNAME`, `BAYOU_ADMIN_PASSWORD`, `BAYOU_AUTH_SECRET` (32+ bytes),
`BAYOU_STORAGE_ENCRYPTION_KEY` (base64-encoded 32 bytes), `BAYOU_ENGINE_SYNC_TOKEN`,
and a distinct `BAYOU_VALIDATION_INGEST_TOKEN`. Bundled Postgres additionally needs
`POSTGRES_PASSWORD` and `DATABASE_URL` pointing to `bayou-postgres:5432/bayoudb`
as user `bayoudb`; bundled ClickHouse needs `CLICKHOUSE_PASSWORD`. These passwords
must match the database's initialized storage. Do not rotate them by replacing
environment variables. Encryption-key rotation is not implemented.

## Scaling, upgrades, and deletion

Each workload selects fixed `replicas` (default 1), or `autoscaling`:

```yaml
engine:
  image: registry.example.com/bayou-engine:0.1.0
  resources:
    requests: {cpu: "1", memory: 2Gi}
    limits: {memory: 4Gi}
  autoscaling:
    minReplicas: 2
    maxReplicas: 12
    targetCPUUtilization: 65
```

Autoscaling uses CPU utilization against CPU requests and a five-minute downscale
stabilization window. Supply requests matching your workload. Web replicas each
hold a Postgres pool of up to 20 connections; budget database connections for the
maximum web replica count. Engine sampling quotas are per process. HPAs do not
scale databases or add cluster nodes. Use your cluster's node autoscaler separately.

Change the web/engine image tags together for a coordinated release. Changing the
web image or `spec.migrationRevision` pauses both workloads and removes their HPAs,
waits for all application pods to exit, runs the initialization Job, then restores
replicas and autoscaling. **Schema upgrades have application downtime.** Engine-only
image changes use an ordinary rolling update; use a new migration revision when
that release also requires schema changes. The engine drains active HTTP requests
on SIGTERM; interrupted backfills retain their existing partial-failure semantics.

Failed initialization leaves both applications stopped. Inspect
`kubectl -n bayou describe bayoucluster bayou`, the Job and its logs. Logs identify
the failed step without printing database driver output or credentials. Correct
the cause, then delete only the failed Job named in `.status.migrationJob` to retry.
A superseded initialization Job must finish or be deleted before another revision
starts; this also applies to an older Job stuck pulling an incorrect image.
Completed Jobs are retained as initialization receipts. Do not delete them as
routine cleanup: their absence deliberately triggers another offline initialization.

Deleting a BayouCluster removes its application/controller-owned resources.
StatefulSet PVCs and the generated Secret survive; external Secrets and databases
are untouched. Delete retained data explicitly only when you intend to discard it.
Uninstalling the Helm release stops the operator; it does not delete instances or
the CRD. Helm does not upgrade CRDs automatically: apply the new `crds/` directory
before upgrading the operator. Back up custom resources and databases first.

## Cluster smoke test

After Ready, log in, create a descriptor/metric and producer key, send an event to
the HTTPS `/ingest` endpoint, and query the metric. Exercise the console test-event
action as well: this verifies both HTTPS credential directions and storage grants.
Check `kubectl -n bayou get hpa` for valid CPU metrics, then generate representative
load and verify engine replicas increase and later stabilize. Delete one engine
pod and confirm replacement and producer retry behavior. Verify PVC/Secret
retention in an expendable evaluation namespace before relying on it for recovery.

API-server tests cover controller behavior; they do not establish storage-driver,
ingress, image, database-runtime, or autoscaling behavior in your cluster.
