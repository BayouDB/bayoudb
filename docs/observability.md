# OpenTelemetry operations and dogfooding

BayouDB exports metrics over standard OTLP/HTTP only when explicitly enabled.
There are no payloads, prompts, credentials, or event bodies in metric values or
attributes. The engine emits 26 bounded instruments; `definition_id` remains an
OTel dimension for rule diagnosis but the dogfood adapter deliberately drops it.
Write instruments describe client write-group submissions: attempted, committed,
and failed groups; attempted and committed rows; partition fan-out, latency,
exact encoded body sizes, and
stable error-kind/retryability classes. ClickHouse decides which concurrent
`async_insert` submissions share a server flush; inspect that behavior in
`system.asynchronous_insert_log` rather than inferring it from client groups.

## ClickStack evaluation

**Conclusion: do not make ClickStack the BayouDB backend or add it to the default
Compose deployment.** Re-evaluate for a larger production deployment that wants
HyperDX's UI and can operate a separate observability stack.

Evidence is pinned to HyperDX/ClickStack release `@hyperdx/app@2.32.0`, commit
`31a461db46d23439c4b72c80be02d6991e924921`. Reproduce the reviewed inputs:

```sh
./scripts/evaluate-clickstack.sh
```

The recorded output was:

```text
compose_sha256=f4cf1d95340b2eb8c55d877718fdd9b2b852ce20bb95e19607406e728545443c
license_sha256=31ab1c54bde1ea715d7d759064d94e668be1dcfa2c29876a512f4bb09438c72d
services=db,otel-collector,app,ch-server,internal,
clickhouse_image=clickhouse/clickhouse-server:26.5-alpine
conclusion_inputs=PASS
```

| Criterion | Evidence / conclusion |
| --- | --- |
| License | Repository license is MIT. Acceptable. |
| OTel signals | Bundled collector exposes OTLP gRPC 4317 and HTTP 4318; default sources cover metrics, logs, and traces. Acceptable. |
| ClickHouse compatibility | The evaluated stack owns a separately configured `clickhouse-server:26.5-alpine`; BayouDB pins `26.3.17.56-alpine`. Pointing its schema-creating collector at BayouDB's application database would couple independent migrations and an untested server version. Reject sharing the application database. |
| Footprint | Four runtime services: MongoDB, collector, HyperDX app, and a second ClickHouse. This is materially larger than BayouDB's two-store baseline. No memory number is claimed because the evaluation did not run a representative retained-data load. |
| Persistence | Upstream persists MongoDB and ClickHouse volumes. Backups and retention become a second stateful operating boundary. |
| Auth/TLS | Upstream comments warn against exposing database ports; production still needs TLS termination and strong HyperDX/API credentials. BayouDB must not inherit demo network defaults. |
| Complexity | Version upgrades, two stateful backups, collector schema ownership, and an extra UI are not justified for BayouDB's current 26 instruments. |

The accepted smaller alternative is the pinned upstream OTel Collector
ClickHouse exporter in `docker/compose.observability.yaml`. It writes its own
`otel` database on the existing ClickHouse server, with seven-day TTL, while
keeping those tables and migrations separate from `bayoudb`. This provides a
queryable OTel backend without ClickStack's MongoDB, UI, or second ClickHouse.
The collector configuration was validated with image digest
`sha256:45392d534c1edcc809c2d112394029246bc679d2ae5ea7081414a1fc74f2c621`.

## End-to-end dogfood topology

```text
bayou-engine tracing events
  -> tracing-opentelemetry MetricsLayer
  -> OTLP/HTTP collector :4318
       -> ClickHouse `otel.*` tables (operational OTel backend)
       -> bounded OTLP/JSON adapter
            -> authenticated POST /ingest
            -> normal BayouDB definition
            -> BayouDB `metrics` aggregate
```

The adapter accepts metrics only, requires names beginning `bayou.`, emits only
`eventName`, `service`, `metric_name`, numeric `value`, timestamp, and the
allow-listed `code`/`reason` attributes, and caps each export at 4 MiB/1,000
points. It never handles logs or traces. Adapter requests carry
`x-bayou-otel-dogfood`; the engine still authenticates and writes them but
suppresses telemetry for those requests, which prevents recursive self-export.
The header is not an auth bypass.

### Bootstrap

1. Start and migrate the normal stack and control plane.
2. On a fresh dogfood configuration, seed through the normal authenticated
   control API. Each descriptor/definition/key mutation uses the same
   transaction and snapshot-version bump as the UI. The command prints the
   dedicated key once; put it in the secret manager, never in a checked-in file:

   ```sh
   BAYOU_ADMIN_USERNAME=... BAYOU_ADMIN_PASSWORD=... \
     ./scripts/bootstrap-otel-dogfood.py
   export BAYOU_DOGFOOD_INGEST_KEY='byu_...'
   export BAYOU_DOGFOOD_INGEST_KEY_SHA256="$(printf %s "$BAYOU_DOGFOOD_INGEST_KEY" | shasum -a 256 | awk '{print $1}')"
   ```

   The seed creates the `eventName=bayoudb.otel.metric` descriptor and one
   enabled numeric definition: expression `value`, wall-clock timestamp,
   30-second granularity, and only `metric_name`/`service` labels.
   `metric_name` is bounded by the engine's checked-in instrument set. Do not
   promote arbitrary attributes or `definition_id` to labels. The script is
   deliberately one-time rather than a reconcile loop; rerunning would create
   duplicate definitions and keys.
3. Start the opt-in services:

   ```sh
   docker compose -f docker/compose.observability.yaml up -d
   ```

4. Start the engine with both the exporter and metric callsites enabled:

   ```sh
   OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
   OTEL_METRIC_EXPORT_INTERVAL=10000 \
   BAYOU_DOGFOOD_INGEST_KEY_SHA256="$BAYOU_DOGFOOD_INGEST_KEY_SHA256" \
   RUST_LOG='info,bayou::metrics=info' \
   just dev-engine
   ```

5. Send ordinary producer traffic. Within one export interval, verify both
   paths without exposing credentials:

   ```sql
   SELECT MetricName, count() FROM otel.otel_metrics_sum
   WHERE ServiceName = 'bayou-engine' GROUP BY MetricName ORDER BY MetricName;
   ```

   Then query the dogfood definition in BayouDB's data browser. It must contain
   a `metric_name=bayou.ingest.events.accepted` series. Stop the adapter and
   repeat traffic to distinguish the OTel backend path from the self-ingest
   path; the former continues while the Bayou aggregate stops.

The collector and adapter are opt-in and restart-safe. The collector recreates
only its dedicated `otel` schema; the adapter is stateless. Rotate/revoke the
dedicated key exactly like any producer key. In production use TLS for both OTLP
and ingestion network boundaries; the local Compose path is loopback/private
Docker networking only.

## Verification

The implemented spike was run against the pinned local ClickHouse and collector:
the Rust SDK emitted `bayou.ingest.events.unmatched=7`, the collector debug
exporter reported the metric batch, `otel.otel_metrics_sum` stored a row with
value 7, and the bounded adapter test converted the OTLP point without the
unknown secret/high-cardinality attributes. Reproduce it after starting the
opt-in stack (the adapter key may point to a disposable authenticated fixture):

```sh
BAYOU_RUN_OTEL_SMOKE=1 \
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
OTEL_METRIC_EXPORT_INTERVAL=500 \
  cargo bench --locked -p bayou-bench --bench otel_smoke

python3 -m unittest docker/otel/test_dogfood.py

docker run --rm \
  -v "$PWD/docker/otel/collector.yaml:/etc/otelcol/config.yaml:ro" \
  -e OTEL_CLICKHOUSE_ENDPOINT='tcp://host.docker.internal:9000?dial_timeout=10s' \
  -e OTEL_CLICKHOUSE_USER=bayoudb \
  -e OTEL_CLICKHOUSE_PASSWORD=bayoudb_dev_password \
  -e OTEL_CLICKHOUSE_DATABASE=otel \
  otel/opentelemetry-collector-contrib:0.136.0 \
  validate --config=/etc/otelcol/config.yaml
```
