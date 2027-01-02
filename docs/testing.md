# Testing strategy

This document describes which tests run in each layer, how to run them, and how
live tests isolate their ClickHouse and Postgres state.

CI reports live API integration and each browser acceptance mode as separate
steps. Once Chromium is installed, all browser modes run even if an earlier
suite fails; failures still fail the job. Each mode writes diagnostics beneath
its own `apps/web/test-results/playwright/` subdirectory so later runs cannot
erase an earlier failure's trace.
Mode-independent browser suites run once alongside Phase 4; subsequent steps
select their mode's test file rather than repeat the same shared journeys.

## Property tests

Use [Hegel](https://hegel.dev/) for contracts that hold across inputs: exact
round-trips, invariants, state transitions, and agreement with a simple reference
model. Prefer generators that construct valid domain inputs, plus separate
properties for near-valid rejected inputs. Check what output means, not just
whether it looks valid. Keep examples for fixed wire encodings, documented
corner cases, and reduced regressions. Keep live and browser tests for outcomes
that depend on real services or UI behavior.

Properties run as part of the normal test targets, with no database services:

```sh
cargo test --workspace --locked
(cd operator && make test)
(cd apps/grafana-datasource && bun run test:backend && bun test)
(cd apps/web && bun run test)
```

The Hegel development dependencies supply the engine on supported platforms;
no Python runtime or test server is needed. Use the pinned Bun version for both
TypeScript suites. The root `hegel.toml` sets a budget of 1,000 generated cases per
local or CI property. Hegel may finish sooner when it exhausts a finite input
space. CI uses Hegel's deterministic profile; local runs can save and replay
shrunk counterexamples in ignored `.hegel/` directories. Use
`HEGEL_DEFAULT_PROFILE=deep` for 5,000 cases or `HEGEL_TEST_CASES` for a custom
budget. When changing the profile or seed, pass `-count=1` to `go test` to force
execution rather than relying on Go's cached result. When investigating a failure,
keep the reported minimized input and record it as an ordinary regression if the
contract warrants it; the local replay database is not checked in.

The live ClickHouse range-average property in `query-analysis.sql.live.ts` uses
30 cases because each case performs a real insert and query.

## Kubernetes operator

From `operator/`, `make test` runs resource and admission properties under Go's
race detector, then vet. `make test-api` runs only the live API suite, using a
disposable Kubernetes API server and etcd to exercise
CRD admission, server-side apply, migration gates, database readiness, HPA field
ownership, drift repair and retained credentials. No Docker or cluster is required.
These tests simulate workload status, not container execution. Container image
builds are a separate CI check; perform the real-cluster smoke test in
[`kubernetes.md`](kubernetes.md#cluster-smoke-test) before a deployment release.

`cd apps/web && bun test ./integration/kubernetes-init.live.ts` exercises the exact
initialization command on isolated real databases: failure after Postgres/auth
setup, safe resumption, canonical ClickHouse provisioning, and idempotent rerun.

## Tenant isolation acceptance

`bun run test:integration` includes `tenancy.live.ts` for Postgres RLS, cross-tenant
foreign keys, pooled transaction isolation, privileged-table denial, and scoped
snapshots; `tenancy-stack.live.ts` verifies two tenants with identical event
selectors through actual ingestion and Query API results. `mcp.live.ts` checks
organization switching and refresh-token tenant binding. Run
`bunx playwright test integration/browser/tenancy.pw.ts` from `apps/web` to exercise
login, platform organization provisioning/switching, catalog separation, and
one-time query-key state clearing in Chromium. These suites use isolated databases
on the shared stack.

## Archive and backfill acceptance

For demo startup batching, run `bun test scripts/demo.test.mjs` from the root.
With the shared databases running, run
`cd apps/web && bun test ./integration/demo-backfill.live.ts`. It compares serial one-minute HTTP requests with
the concurrent TypeScript gRPC producer using the same hour of synthetic events on Node and the
debug engine. It verifies identical stored bucket/series counts, sums, and
distinct strings, plus no replay on a completed restart. A separate run interrupts
the rolling gRPC producer with SIGINT and resumes from disk in a new Node process. Two runs per approach
write timings to `target/benchmark-results/demo-backfill/measurements.json`;
timings are diagnostic, not a CI threshold. The fixture uses isolated databases.

For a release concurrency sweep, build the release engine and production web app
first (`cargo build --release -p bayou-engine --locked` in the root and
`bun run build` in `apps/web`). From `apps/web`, run
`BAYOU_DEMO_BACKFILL_SWEEP=1 bun test ./integration/demo-backfill.live.ts`.
This mode compares four hours of identical history at 8, 16, 32 and 64 slots.
It checks stored results across all runs and writes elapsed times, event counts
and Node peak RSS to `target/benchmark-results/demo-backfill/sweep.json`.
Allow several GiB of free memory for the producer, engine and database.

With a populated `just demo` running and uv installed, run
`just demo-notebook check` in a second terminal. This executes the checked-in
marimo example against the live Python gRPC SDK, including all four chart
choices, the ranked query and an empty window. It leaves the editable notebook
copy untouched.

For the provisioned demo dashboards, run `just build-demo-sdk`, then run from `apps/web`:
`bun --env-file ../../.env ../grafana-datasource/scripts/game-demo-live.mjs`.
This uses isolated storage and temporary Grafana dashboards, seeds one hour
(three incident cycles), checks every generated target with all/filtered inputs,
and exercises the real browser. It checks offer counts against purchase events,
audience intersections/differences against known populations, and SLO compliance
and burn against session outcomes. Screenshots of all three intelligence sections
land in `target/benchmark-results/game-demo/`. Grafana must already be running.

With the shared stack running, execute:

```sh
cargo test -p bayou-clickhouse --test archive -p bayou-engine --test archive -- --ignored
cd apps/web
bun test ./integration/backfill.live.ts
```

The Rust integration tests verify exact JSON retention, tenant and expiration
filters, overlapping descriptor deduplication, pagination, and acknowledged archive
failure before metric writes. The full-stack test verifies creation-only replay
through the real extractor, computed-array selection and decimal values, original arrival buckets,
continued live collection, isolation from existing metrics, authenticated worker
commands, concurrent claim exclusion, and terminal partial-failure status without
requeue. It runs against isolated databases and is included in `test:integration`.
Background TTL merge timing and transport failures after an unknown commit are not
simulated; expiry is enforced during reads, and ambiguous jobs never auto-retry.

## Event catalog exploration

`cd apps/web && bun test ./integration/catalog-explorer.live.ts` creates 50,000
retained identities across 100 descriptors and verifies search beyond the first page,
bounded cursor pages, tenant/scope isolation, latest-state and expiry filtering, and
bounded previews for large identity values. It runs in `test:integration` and reads
metadata only. Its printed local search time is diagnostic, not a production SLA.

`bunx playwright test integration/browser/event-catalog.pw.ts` verifies the default
single-descriptor selection, searching beyond page one, keyboard selection, payload
and metadata tabs, searchable descriptors, deep links, fixed pagination, and desktop/
phone layouts against isolated real services. Screenshots are saved under
`apps/web/test-results/playwright/`. Component tests cover request/reset behavior;
service and route tests cover access scopes and authentication before storage.

## Dependency security gate

The web CI job runs `bun run audit`; the Grafana package runs
`bun audit --audit-level=low`. Patched direct dependencies and transitive
overrides in `apps/web/package.json` keep the committed lockfile above the
audited security floors. Keep Next.js and `eslint-config-next` versions aligned.

Both audits include development dependencies and fail on any reported advisory
at low severity or above. Neither package uses advisory exceptions.

## Demo acceptance

`just test-demo-https` requires mkcert, Caddy, and the shared database stack. It
starts isolated Next.js and Caddy processes with a temporary CA (never installed
in the system trust store), rejects an untrusted TLS connection, and verifies
HTTPS discovery, Secure session cookies, CLI registration, consent, PKCE token
exchange, authenticated MCP/JWKS fetching, Origin rejection, and token refresh.

`bun test scripts/demo.test.mjs` checks the deterministic game workload with the
real Zen evaluator, saved-equation publish validation, generated panel contracts,
scoped labels, correlated incidents, and bounded checkpointed delivery. The game
Grafana acceptance seeds isolated databases through the public APIs, checks every
panel request at All/1m and eu-west/mobile/5m, verifies distinct regional/platform
populations and daily concurrency variation across nine shards, checks event vs
array row counts and reseed identity/history reuse, renders all three dashboards,
exercises region/platform filters on the Active players card, and checks that
cross-dashboard links carry only shared filters. It then reads retained samples,
authors four unseeded scalar/array/filtered metrics, and verifies that ordinary
live ticks populate them without producer changes. Evidence goes to
`target/benchmark-results/game-demo/`.

The same acceptance seeds matching hour windows one, three, and seven real days
earlier and compares analysis intersection counts and ratios with the exact
generated identity sets. Generator tests also cover UTC-day membership, cohort
aging, stable attributes, recurring absences, replay order, and month/year/leap-day
boundaries. Daily population sizes remain fixed; multi-day unions grow with churn.

`storage-migration.live.ts` reproduces the demo's schema-v1 snapshot rejection,
then exercises fresh and interrupted upgrades, data preservation, idempotence, and
the actual demo seed script's ingestion/Query API/Grafana provisioning path.

## SaaS onboarding acceptance

`integration/onboarding.live.ts` exercises atomic signup/session provisioning,
rollback on invalid organizations, automatic unique slugs, shared identities,
invitation role isolation, secret hashing, expiry/revocation/reissue, shared password lockout, inviter
revocation, and concurrent single-use acceptance against isolated Postgres.
It is included in `bun run test:integration`.

`bunx playwright test integration/browser/onboarding.pw.ts` verifies mobile signup,
denied organization creation for customer admins and members, organization member
invitations for new and existing accounts, tenant-local role
changes across workspace switching, and the platform directory's global boundary.
`tenancy.pw.ts` verifies cache clearing; `saas-demo.pw.ts` verifies idempotent demo
provisioning through the same invitation APIs. `BAYOU_ACCEPTANCE_PHASE=rbac bunx
playwright test integration/browser/phase8-rbac.pw.ts` retains forced password
change, namespace scope, and global identity invalidation coverage.

## Runtime storage acceptance

`cd apps/web && bun run test:storage` runs browser acceptance against the test Postgres and ClickHouse endpoints. It starts both app processes before configuration, authors metadata, checks unconfigured 503s, completes Settings setup, verifies query/ingestion activation without restarts, exercises password updates, optimistic concurrency, redaction and seed idempotence. `test:acceptance` includes this suite. The normal integration fixture also initializes ClickHouse through the production bootstrap service, rather than replaying historical SQL.

## The decision

> **Integration tests run against a long-lived shared database stack — the
> Compose stack locally, GitHub Actions service containers in CI — and isolate
> themselves by creating a uniquely named, ephemeral database per test, dropped
> when the test finishes.**

No testcontainers. No per-run container lifecycle managed from inside the test
process. The server is a fixture that already exists; the *database* is the unit
of isolation.

### Why

ClickHouse is not a cheap process to start. A cold container needs several
seconds before it answers on 8123, and that cost is paid *per test run* under a
testcontainers model — on every developer's machine, on every push, forever. It
buys isolation we can get more cheaply: `CREATE DATABASE` in ClickHouse is a
metadata operation measured in milliseconds, and it isolates exactly the thing
tests actually collide over, which is table state. Testcontainers also adds a
runtime dependency on the Docker socket from inside the test process, an image
pull path that must be kept in sync with `docker/compose.yaml`, and a second
place where image tags are pinned — three moving parts to maintain in exchange
for isolation we already have.

The shared stack also has the property that matters most for a small team: the
databases a test ran against are **still there afterwards**. When an integration
test fails, you connect to the same ClickHouse the test used and look. Under
testcontainers the evidence is deleted by the time you read the failure.

The honest cost of this decision is that integration tests have a prerequisite —
the stack must be up. That is a one-line `just up`, it is the same stack the
dev loop already needs, and the tests fail with a clear message rather than a
connection-refused stack trace when it isn't running. We accept that trade.

Revisit this decision if either becomes true: tests need to exercise multiple
ClickHouse *versions*, or they need to exercise cluster/replication topology.
Both are things a shared single-node stack genuinely cannot do, and both would
justify the extra machinery. Neither is on the roadmap.

## The layers

Three layers, three homes, three commands.

| Layer | Lives in | Needs the stack | Run with |
| --- | --- | --- | --- |
| Rust unit tests | `#[cfg(test)]` modules inside `crates/*/src/**` | No | `cargo test --workspace` |
| Rust integration tests | `crates/*/tests/*.rs`, each test marked `#[ignore]` | Yes | `cargo test --workspace -- --include-ignored` |
| Web and demo unit tests | `apps/web/**/*.test.ts(x)`, isolated `apps/web/integration/*.unit.ts`, and `scripts/demo.test.mjs` | No | `just test` |
| Web live metadata acceptance | `apps/web/integration/*.live.ts` | Yes | `cd apps/web && bun run test:integration` |
| Phase 4 + 5 + 6 + 7 + derived-authoring Chromium acceptance | `apps/web/integration/browser/*.pw.ts` | Yes | `cd apps/web && bun run test:browser` |
| Phase 6 aggregate route/live + Grafana frame acceptance | `apps/web/integration/postgres.live.ts` | Yes | `cd apps/web && bun run test:integration` |
| Grafana datasource contract/build | `apps/grafana-datasource/tests/*.test.ts` | No | `cd apps/grafana-datasource && bun run check` |
| Query endpoint capacity (operator-run) | `apps/web/scripts/query-capacity.ts` | Yes | `just benchmark-query-capacity` |
| Derived shipping capacity diagnostic (operator-run) | `apps/web/scripts/query-capacity.ts` | Yes | `just benchmark-derived-query-shipping-capacity` |
| Grafana chart equations, including UI save/reload (operator-run) | `apps/web/scripts/grafana-equation-live.ts` | Yes + running Grafana | `just test-grafana-equations-live` |
| Grafana dashboard templating and variable editor | `apps/grafana-datasource/scripts/templating-live.mjs` | Yes + running Grafana | From `apps/web`: `bun --env-file ../../.env ../grafana-datasource/scripts/templating-live.mjs` |
| Starfall Arena demo panels, formulas, restart safety, and rendered dashboards | `apps/grafana-datasource/scripts/game-demo-live.mjs` | Yes + running Grafana | `just test-game-demo-live` |
| Grafana 12.4.6 proxy runtime (operator-run) | `apps/web/scripts/grafana-live.ts` | Yes + Docker | `just test-grafana-live` |

Chart-equation acceptance covers grouped unique users against global and
per-region totals, overlapping platform users, independent time-bucket totals,
input-local filters, invalid grouping rejection, missing/zero denominators, and
the per-input grouping controls through Grafana save/reload. It creates isolated
databases and temporary Grafana resources and cleans them up after the run.

**Rust unit tests** are pure: no network, no clock dependence, no filesystem
beyond `tempfile`. Bucket-boundary math, `label_hash` computation, descriptor
index lookups, Zen rule compilation — all of it belongs here, and none of it
should reach for a database.

**Rust integration tests** are the ones that touch ClickHouse or Postgres. They
live in `tests/` directories, so they link against the crate's public API only,
and **every one of them carries `#[ignore]`**:

```rust
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn ingest_writes_an_aggregate_row() { /* ... */ }
```

`#[ignore]` is the gate. A plain `cargo test --workspace` on a machine with no
stack running skips them and *says so* — `N ignored` in the output — rather than
passing vacuously or failing on a connection error. Adding `--include-ignored`
opts in. This is why the gate is `#[ignore]` and not an environment variable:
an env-var gate that is unset looks identical to a green run, and CI would be
able to silently stop testing anything without turning red.

**Web tests** run under `bun test`. Bun is the package manager and test runner;
the Next.js app itself builds and serves on the Node runtime. Never `bun --bun`.
Bun's `mock.module` registry is process-global. Auth and MCP registry/perimeter
tests that must load the real session or MCP module graph live as
`integration/*.unit.ts`; `test:node` runs them in isolated Bun processes after
the main `lib app scripts` group so a real module cached in one suite cannot
invalidate another suite's authorization mocks.

Database-backed tests live under `apps/web/integration/*.live.ts`, outside Bun's
unit-test discovery, and run explicitly with `bun run test:integration`. That
script runs `postgres.live.ts` and `mcp.live.ts`
sequentially. They mutate process-wide connection environment and share the
Compose stack, so wildcard multi-file execution is intentionally forbidden.
They create uniquely named Postgres and ClickHouse databases, apply the shipped
migrations, and fail loudly when the shared stack is unavailable. The Phase 3/
flat-map coverage applies the real Postgres migration, verifies descriptor and
association transactions, deletion restrictions, definition versioning, the
schema-v3 migration bump, required row-source/scoped-label persistence, and the
authenticated snapshot route. It also covers descriptor-owned timestamp defaults
end to end: a metric with a null override inherits its descriptor's policy, an
explicit override wins over it, inheriting from descriptors whose defaults differ
is rejected, a descriptor source/path/encoding edit mints new metric IDs for its
inheriting metrics in one snapshot bump while a failure-policy-only edit keeps
them, and one ingested event proves the inherited and overridden metrics land in
the buckets their respective policies dictate. The mutation → snapshot poll →
indexed ingest → ClickHouse case runs against required snapshot schema v6 and
proves descriptor scheduling, scalar preservation, and array multi-row
extraction through the full control- and data-plane path.

The full-stack validation acceptance logs in through the public auth route, authors a descriptor and enabled definition, then sends one keyless JSON object through the control/MCP validation boundary before creating any producer key. The shared publisher enforces 256 KiB, performs one authenticated readiness preflight, and makes at most one real `POST /ingest/validation` send with no automatic retry. The fixture proves the distinct control-plane → engine credential is never returned, the requested snapshot is loaded, diagnostics report the current target row committed, and `sumMerge(num_sum) == 49.5` in ClickHouse.

That validation proof is separate from the service-ingestion acceptance contract. The same suite creates and revokes a named `byu_` producer key, polls its snapshot distribution, and exercises public `POST /ingest` directly. Public ingest remains producer-key-only; neither the validation credential nor cookie/MCP authorization substitutes for it.

MCP acceptance requests and consents to exact scope `validation:write`, invokes `publish_validation_event` with the same keyless input, and verifies the existing `TestEventResult`. It proves insufficient scope fails before any engine call and that the tool uses the shared application service rather than the browser route.

The checked-in Chromium journey uses the same `FullStackFixture`. It starts Next.js on the Node runtime and the Rust engine on OS-assigned ephemeral ports with collision-resistant per-run Postgres and ClickHouse databases. The fixture pins `RUST_LOG=info,bayou::metrics=off` because snapshot readiness is proved from the engine's info-level replacement event; a developer's ambient log filter cannot silently disable that proof.

Through rendered, role/label-driven controls it logs in and completes the authoring family: create and edit a descriptor through Define → Review with optional test examples, create an enabled metric through Choose → Shape → Review, publish a one-input equation through Compose → Review, send the keyless validation event, inspect the Accepted → Matched → Extracted → Stored/retained trace, and follow the retained/collected result. The descriptor journey defines explicit shared fields or typed exact conditions and changes its timestamp default through a disclosure. The metric journey proves searchable observed-field selection, reversible label toggling, direct Basic / Expression / Advanced mode changes, preserved advanced extraction controls, automatic selected-event evidence on Review, and transition blocking without relying on hidden commit controls. Sampling is active from engine startup in both modes; the Phase 5 variant consumes the retained event while Phase 4 proves the fallback path.

The Phase 4 journey also contains the local interaction budget sample. It dispatches a descriptor-name edit in Chromium and requires the persistent recipe to reflect it by the next animation frame. The 2026-09-01 local headless sample was **75.30 ms**, under the 100 ms target. Separately, `authoring-evidence.test.ts` drives an injected scheduler without wall-clock sleeps and proves the shared validation callback does not run at 199 ms, runs at exactly 200 ms, and that cancellation removes superseded work.

The journey later creates a named producer key, covers its revocation, and retains direct public `/ingest` producer acceptance independently. It also selects the retained raw sample as the preview source, reproduces `49.5` plus `region=us`, and covers definition/descriptor lifecycle confirmations. Guided authoring asserts one active decision, reachable navigation and commit actions, and no document overflow at both 1440×900 and 390×844. The separate derived-authoring mode proves both a two-input equation with an explicit focused Align stage and a one-input equation that skips Align, including keyboard alignment and the 390×844 document-overflow boundary.

The same route/live case also exercises the Phase 6 backend through the public authenticated route. It inserts additional observations through the production `metrics_ingest` materialized lane, then proves browser and dedicated machine authentication return the same contract for base scan, 30s→5m rollup, partial/global label projection, missing-aware `not_like`, and p50+p99+p999 from one DDSketch read. The machine response is passed through the Grafana datasource's production frame mapper and asserted as labeled time-series frames. It reads immediately after acknowledged writes and uses no aggregate-query sleep.

The phase-isolated `BAYOU_ACCEPTANCE_PHASE=6` Chromium journey operates the rendered data browser against that contract. It verifies the full, partial, and global label projections, stored and coarse buckets, a missing-aware negative filter, and p50+p99+p999 output; every result is exposed both as an accessible table and an SVG chart. The standalone Grafana `bun run check` typechecks the plugin, exercises datasource methods with an injected backend service, tests build-origin rejection and generated secure proxy configuration, and reproducibly emits `dist/`.

`just test-grafana-live` is the Docker-gated runtime layer. It starts the isolated full-stack fixture, rebuilds the plugin for the fixture origin, force-recreates pinned Grafana 12.4.6, provisions `secureJsonData`, verifies the key is absent from datasource JSON, and sends scalar and percentile requests through Grafana's real datasource proxy. Headless Chromium then performs Grafana's **Save & test** action and verifies scalar plus p50/p99 frame legends in real time-series panels. Finally, the harness removes the query-key digest, restarts the control plane, and proves the same proxy request is rejected. Evidence is written to `target/benchmark-results/grafana-runtime-local.json`.

The route/live case uses the same processes to prove the wider sampling
contract: default-on descriptor and unmatched quotas retain one row from
immediate repeats; descriptor expiry is exactly the fixed seven-day retention;
unauthenticated and capability-mismatched sample access
fails; authorized reads return private, uncached exact payloads; the preview consumes that payload; and the
metric remains `sumMerge(num_sum) == 49.5`. Playwright retains traces and
screenshots only when the journey fails.

Descriptor discovery has a dedicated isolated ClickHouse suite (`integration/sample-discovery.live.ts`): 5,000 distinct payloads collapse into shared-field groups; content search runs before pagination; latest-state resolution hides superseded payloads; nested null, scope authorization, keyset cursors, and long grouping values remain addressable. Component regressions verify creation without examples, mixed matching cases, explicit sent-event acceptance, preserved typed selectors and timestamps, and metadata-only discovery until an example is selected. The authenticated discovery route is also exercised by the live Postgres/control-plane suite.

Sampling transport and explorer freshness have focused regressions below that live layer. `bayou-clickhouse` drives two writes through one `SampleWriter` while the first accepted connection becomes unusable, proving the sparse writer establishes a fresh connection rather than reusing idle state. The Event Explorer component starts from an empty catalog response, discovers the first asynchronously retained row on its visible-only refresh interval, and proves a hidden document issues no interval reads.

## How isolation works

The lever is a **per-test ephemeral database with a unique name**. Nothing else
— no table-name suffixing, no truncation between tests, no serialized test
execution.

### The name

```
bayou_test_<run_id>_<seq>
```

- `run_id` — a short `[a-z0-9_]+` token, computed **once per test process**. Read
  from `BAYOU_TEST_RUN_ID` if set (CI sets it to `ci<run_id>_<attempt>`),
  otherwise generated as 8 lowercase hex characters derived from the process
  start time in nanoseconds mixed with the PID. This is what keeps two
  simultaneous `cargo test` invocations — your terminal and your editor, or two
  CI jobs on one runner — from colliding.
- `seq` — a zero-padded counter from a process-global `AtomicU64`, incremented
  once per database created. This is what keeps *tests within one process* from
  colliding, which matters because `cargo test` runs test functions on parallel
  threads by default. We do not set `--test-threads=1`; the isolation is real,
  so the parallelism is free.

The character set is `[a-z0-9_]`, which is a legal unquoted identifier in both
ClickHouse and Postgres.

### How a test obtains one

Through a helper crate, `bayou-testkit` (`crates/bayou-testkit`), a workspace
member every other crate takes as a `dev-dependency` only. Its shape:

```rust
// Creates bayou_test_<run_id>_<seq>, applies the canonical storage schema, and
// returns a handle whose Drop issues DROP DATABASE.
let db = bayou_testkit::clickhouse().await;

db.name();        // "bayou_test_a3f91c02_000004"
db.http_url();    // base URL for HTTP inserts/queries
db.client();      // a MetricWriter already bound to this database
db.config();      // the ClickHouseConfig behind it, for a hand-built writer
db.query(sql);    // one statement against this database
db.scalar(sql);   // the same, TabSeparatedRaw and trimmed
db.settings();    // the endpoint and credentials this handle is bound to

// Two fixtures for things a test cannot express any other way without
// hand-writing DDL for the production schema:
db.optimize_metrics();   // OPTIMIZE TABLE metrics FINAL — read genuinely
                         // merged states, not query-time grouping over parts
db.drop_ingest_table();  // make every later write fail with UNKNOWN_TABLE,
                         // the only route to a real permanent server error
```

One more entry point exists for a reason the shape above does not show:
`bayou_testkit::clickhouse_with(ClickHouseSettings { .. })` — the same, at an
explicitly chosen endpoint. The environment is process-global, so a test that
needs to point the harness elsewhere cannot use a variable without racing every
other test in the process. This is the seam the fail-loudly test uses.

### What the testkit is not

**It is the lowest layer, and it depends on nothing above `bayou-clickhouse`.**
That is a rule, not an accident. Every crate a later phase adds will want an
ephemeral database, and each one inherits whatever the testkit depends on — so
a dependency added here is a dependency added to every future test suite.

The concrete case already settled: the in-process ingest server used to drive
`POST /ingest` over real TCP lives in `crates/bayou-engine/tests/support/mod.rs`,
beside its one consumer, **not** here. Putting it here would give the testkit a
normal dependency on `bayou-engine`, and `bayou-clickhouse`'s write-path tests
would then build the entire HTTP server in order to exercise a path that knows
nothing about HTTP. If a second consumer ever appears, that is the moment to
reconsider — not before.

Three rules the helper must hold to:

1. **Migrations run on create.** The handle is not returned until the schema
   from `apps/web/lib/storage/schema.json` is applied. A test never does its own DDL for
   the production schema — otherwise the schema under test drifts from the
   schema that ships.
2. **`Drop` drops the database.** RAII, not a cleanup call the test has to
   remember. `Drop` is not async, so the teardown uses a blocking HTTP request;
   that is acceptable for a `DROP DATABASE` on a local server.
3. **Unreachable means panic, never skip.** If the stack is not up, the helper
   panics with a message naming the endpoint it tried and telling the reader to
   run `just up`. It must never degrade into a no-op that lets the test pass.

The equivalent entry point for Postgres is `bayou_testkit::postgres()`, with the
same naming scheme and three rules and `WITH (FORCE)` cleanup so a leaked
connection cannot block teardown. It applies every ordered
`migrations/postgres/*.sql` file before returning a `tokio_postgres::Client`.

### Connection settings

The helper reads these, with defaults that match `docker/compose.yaml` and
`.env.example`, so a developer who has run `just bootstrap` needs to set nothing.

| Variable | Default | Status |
| --- | --- | --- |
| `BAYOU_TEST_CLICKHOUSE_URL` | `http://127.0.0.1:8123` | **Read today** |
| `BAYOU_TEST_CLICKHOUSE_USER` | `bayoudb` | **Read today** |
| `BAYOU_TEST_CLICKHOUSE_PASSWORD` | `bayoudb_dev_password` | **Read today** |
| `BAYOU_TEST_RUN_ID` | *(generated per process)* | **Read today** |
| `BAYOU_TEST_POSTGRES_URL` | `postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres` | **Read today** |

`BAYOU_TEST_RUN_ID`, when set, must match `[a-z0-9_]+` and be at most 32
characters. It is validated rather than sanitised: a hyphen or an upper-case
letter panics naming the variable and the value, because mangling it silently
would produce a name that no longer identifies the run, and passing it through
would produce a SQL syntax error a long way from its cause. An empty value is
treated as unset.

> **`127.0.0.1`, not `localhost` — do not "tidy" this back.** Compose publishes
> both services on IPv4 only (`0.0.0.0:8123`, `0.0.0.0:5432`); neither is bound
> on `::`. `localhost` is a dual-stack name, so whether it reaches the container
> depends on the host resolver's address order and on whether the client falls
> back from `::1` to `127.0.0.1` — a client that does not fall back stalls until
> its connect timeout, with no error to read. `127.0.0.1` removes the variable
> entirely and costs nothing. This is the same reason the healthcheck in
> `docker/compose.yaml` uses `http://127.0.0.1:8123/ping` rather than
> `localhost` (see the task-3 report), and the same value
> `crates/bayou-clickhouse` uses for its own default.
>
> Worth knowing before you test this: on **macOS with Docker Desktop**,
> `localhost` works fine for both services over both `::1` and `127.0.0.1` —
> Docker Desktop's proxy accepts IPv6. Finding that `localhost` works on your
> machine is therefore not evidence that this note is wrong; it is exactly the
> platform-dependence the note is about. The default has to hold on Linux and
> in CI too.

`BAYOU_TEST_POSTGRES_URL` points at the `postgres` maintenance database. The
helper connects there to create an isolated database, then reconnects to that
database before applying migrations.

The application databases created by `docker/compose.yaml` (`bayoudb` on both
servers) are the **development** databases. Integration tests never write to
them.

## Running integration tests locally

From the repo root, verbatim:

```sh
# Once, or whenever the stack is down. Waits for both health checks.
just up

# Everything: unit tests plus integration tests.
cargo test --workspace --locked -- --include-ignored

# Or, equivalently:
just test-integration
```

Phase 3 focused checks:

```sh
cargo test --locked -p bayou-core
cargo test --locked -p bayou-engine
cargo test --locked -p bayou-engine --test snapshot_sync

cd apps/web
bun run typecheck
bun run lint
bun run test
bun run test:integration   # requires just up; includes v3 poll → indexed multi-row ingest → ClickHouse

bunx playwright install chromium  # once per machine
bun run test:browser       # requires just up; rendered journey (Phase 5 mode by default)
bun run test:phase4        # route/live suite + phase-isolated pasted-JSON browser closure
bun run test:phase5        # route/live sampling + real-sample browser acceptance
bun run test:phase6        # six live query shapes including a derived source; chart lines stay series/measurement-local
bun run test:derived-authoring  # route/live + the guided derived-metric publish journey
bun run test:acceptance    # route/live once + Phase 4, 5, 6, and derived-authoring browsers

cd ../grafana-datasource
bun install --frozen-lockfile
bun run check              # typecheck + frame/contract tests + reproducible dist build

# Live labels/label_hash and definition-local timestamp rejection:
cargo test --locked -p bayou-engine --test ingest \
  indexed_labels_hash_and_definition_local_timestamp_rejection_round_trip \
  -- --include-ignored
```

Sample writes run on a bounded background worker after metric acknowledgement.
Live tests therefore poll the isolated ClickHouse database for retained rows rather
than assuming the sample is committed when `/ingest` returns.

The no-stack engine suite includes two deterministic 1,000-definition fixtures.
The selectivity fixture resolves exactly one descriptor, evaluates exactly its 100
candidate definitions, emits no non-candidate statistics, and writes only candidate
rows. The overlap fixture separately proves a definition reached through two resolved
descriptors is evaluated once, while array cases prove one evaluation can emit
multiple source-attributed rows. `snapshot_sync` verifies required schema-v3 wire
compilation, required row-source/scoped-label fields, complete held snapshots, and
last-known-good retention.


### Phase 3 benchmarks

Run the descriptor scheduler and indexed parse/schedule/extract boundaries from
the repository root:

```sh
cargo bench --locked -p bayou-bench --bench descriptors
cargo bench --locked -p bayou-bench --bench ingest -- 'ingest/parse_schedule_extract'
cargo bench --locked -p bayou-bench --bench ingest -- 'ingest/array_schedule_extract/1024'
```

The descriptor harness builds indexes and deserializes events before timing. It
measures resolution, lookup/dedupe, and their combination independently at 10,
1,000, and 10,000 total definitions with a constant `k = 10`, for both hits and
misses. A fixed `N = 10,000` sweep over `k = 1, 10, 100, 1,000` reaches every
candidate through two descriptors and asserts once-only output before timing.
The parse/schedule/extract fixture includes descriptor resolution and index
lookup; the array fixture evaluates one event with 1,024 object items, event and
item labels, and asserts exactly 1,024 rows. Writer/network work remains
excluded. JSON-to-`Variable` coverage is part of these indexed boundaries rather
than a flat legacy fixture.


Fresh indexed reference measurements for the parse/schedule/extract and
array schedule/extract fixtures are recorded when the gates are enabled.
The historical flat parse evidence is intentionally not carried forward:
its workload did not include descriptor/index lookup or multi-row construction
and is not comparable.


### Zen runtime upgrades

The [Zen v2 upgrade review](benchmarks/zen-v2-2026-10-14.md) records version
mapping, breaking changes, and same-host before/after production-path measurements.
The `zen` harness also compares fresh VM, reused VM, reused VM+Scope, and
`Isolate::run_compiled`. Keep timing separate from build/test jobs. Numeric input
regressions belong in `bayou-engine::event_json` and `batch` tests; array expression
semantics are shared with Node through `fixtures/extraction/array-source-expressions.json`.

### CI benchmark regression gates

`just benchmark-gates` runs a release-mode, machine-readable gate over only
in-process deterministic paths. It records indexed parse/schedule/extract
medians plus the AOT/interpreted loops. The checked-in policy is deliberately
broad for shared `ubuntu-latest`:

| Gate | Threshold |
| --- | ---: |
| Indexed parse/schedule/extract | ≤ 10,000 ns/event |
| Indexed array schedule/extract | ≤ 5,000 ns/emitted row |
| Compiled Zen evaluation | ≤ 1,000 ns/evaluation |
| AOT advantage over interpreted | ≥ 1.20× |

The indexed reference measurements are refreshed with this cutover; the old
2,343 ns flat evidence is not comparable. A failure prints observed and expected
values and CI always uploads `target/benchmark-results/ci-gates.json`.


Criterion's live query benchmark and the POST→ack harness are excluded. Database
flush scheduling, service-container load, and network timing make them useful
operational evidence but poor regression gates. A deliberately injected
`>10 µs/event` delay or loss of AOT compilation makes `ci_gate` exit non-zero;
the comparator itself is also directly exercised on every normal run.

### End-to-end ingest acknowledgement measurement

For a sustained metric-count sweep with concurrent time-series reads, run
`just benchmark-ingest`. It measures 1/2/4/8/16 matching metrics per event with
a separate load-generator process, committed acknowledgements, exact stored
count verification, and offline HTML/JSON/CSV output. See
[the ingest-capacity benchmark](benchmarks/ingest-capacity.md) for configuration,
measurement boundaries, and generator calibration. Query latency in this suite
is measured at the ClickHouse HTTP boundary, not the web Query API.

`just benchmark-ingest-ack` starts the real axum router on an ephemeral TCP
port, authenticates with a dedicated in-memory snapshot key, writes through the
production `MetricWriter` into a migrated ephemeral ClickHouse database, warms
five requests, then runs 25 waves of four concurrent 100-event requests. It
asserts every response succeeds and immediately confirms the merged count with
SQL. It reports POST-start→ack p50/p95/p99, sustained acknowledged events/s,
failures, workload shape, OS/architecture, and a separate request-start→first
confirming-SELECT probe. Ack itself is the product's queryability boundary; the
extra SELECT is diagnostic and must not be conflated with the ack histogram.

Environment overrides support a reproducible matrix:

```sh
BAYOU_ACK_BATCH_SIZE=100 BAYOU_ACK_CONCURRENCY=4 BAYOU_ACK_SAMPLES=25 \
  just benchmark-ingest-ack
```

Reference run on 2026-07-28: Apple M1 MacBook Air, 8 cores/16 GB, macOS
(aarch64), Rust 1.97.1, Docker Desktop, pinned ClickHouse 26.3.17.56; ~35-byte
numeric events; batch 100; concurrency 4; one matching numeric definition; 100
measured requests after warmup. Result: **1,832 acknowledged events/s**, zero
failures, POST→ack **229 ms p50 / 243 ms p95 / 243 ms p99**. A separate probe
measured 196 ms to ack and **206 ms request start→confirming SELECT**, with all
10,600 acknowledged fixture rows queryable. Raw machine-readable output is
written to `target/benchmark-results/ingest-ack-local.json` and is intentionally
not checked in because it is host-specific.

Initial evaluation targets for exactly this fixture are ≥1,500 acknowledged
events/s/node, ≥1,000,000 compiled definition evaluations/s/core, and <500 ms
POST-start→queryable p95. Definition throughput is isolated at `k=1`; for real
candidate count `k`, report both events/s and evaluated definitions/s rather
than extrapolating silently. Re-baseline with production payload size, metric
mix, descriptor hit rate, `k`, hardware, and concurrency before treating these
as capacity commitments.

### Phase 6 projected-label query benchmark

`query_projection` is a stack-gated custom benchmark rather than a Criterion
microbenchmark. It creates a migrated ephemeral ClickHouse database, inserts
through `metrics_ingest`, runs the shipped materialized view, and optimizes the
result before timing. The decision fixture is one numeric metric over one day:
10,000 full series × 2,880 30-second buckets = 28.8 million stored rows, with
eight labels per row. It projects `platform` and `region` into 256 series,
then rolls states into 5-minute buckets over 1h, 6h, and 24h wide scans with
no label predicate. The hash candidate sorts keys by raw UTF-8 bytes and hashes
the same little-endian length-prefixed bytes as `bayou_core::LabelSet`; it does
not hash ClickHouse's native `Map` representation.

```sh
just up

# Development fixture: validates the same query shapes, not decision evidence.
BAYOU_RUN_CLICKHOUSE_BENCH=1 \
  cargo bench --locked -p bayou-bench --bench query_projection -- \
  --series 1000 --samples 3

# Phase 6 decision fixture.
BAYOU_RUN_CLICKHOUSE_BENCH=1 \
  cargo bench --locked -p bayou-bench --bench query_projection -- \
  --series 10000 --samples 7
```

An ordinary `cargo bench -p bayou-bench` exits this target without touching a
database unless `BAYOU_RUN_CLICKHOUSE_BENCH` is present. Fixture construction
is untimed and chunked only to bound the materialized view's per-insert
aggregation memory; every timed query reads the same final physical table.
Each variant is warmed once per scale, measured in alternating A/B then B/A
order, uses `FORMAT Null`, disables the query cache, and carries a unique
`log_comment`. Measurements combine client wall time with `system.query_log`
server duration, rows, bytes, memory, and user/system CPU profile events.
Queries are bounded by 30 seconds and 2 GiB; timing thresholds are not in CI.

Before timing each scale, the harness requires exact equality of the complete
ordered `(bucket, projected map, total)` result sets. It also verifies the
expected source-row and output-group counts (3,072 / 18,432 / 73,728), equal
merged totals, and identical `read_rows`/`read_bytes` between variants. Before
any timing, a deliberately non-canonical-order projected map and three fixture
series are hashed independently with `bayou_core::LabelSet` and compared with
the SQL/stored `UInt128` values. This locks sorting, length-prefixing, SipHash
variant, and byte order without duplicating the SQL expression on both sides.

Reference decision run on 2026-07-28 ([raw output](./benchmarks/query-projection-canonical-2026-07-28.txt)): Apple M1 MacBook Air, 8 cores, 16 GB host
RAM, macOS 26.5.2, Docker Desktop 28.1.1 with 8 CPUs and 7.75 GiB RAM,
ClickHouse 26.3.17.56, Rust 1.97.1. The corrected canonical-hash run replaced
an earlier invalid native-`Map` hash comparison. Fixture setup plus `OPTIMIZE
FINAL` took 463.958s and was excluded. All correctness gates passed. Seven
paired samples produced:

| Scale | Variant | Median wall | p95 wall | Median server CPU | Peak memory | `read_rows` | `read_bytes` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1h | Map | 131.678 ms | 183.483 ms | 539.791 ms | 63.554 MiB | 1,204,224 | 352,175,708 |
| 1h | Canonical hash | 189.175 ms | 215.550 ms | 833.646 ms | 74.063 MiB | 1,204,224 | 352,175,708 |
| 6h | Map | 567.569 ms | 649.403 ms | 3,260.825 ms | 94.722 MiB | 7,200,768 | 2,105,867,438 |
| 6h | Canonical hash | 851.349 ms | 944.392 ms | 5,244.304 ms | 105.973 MiB | 7,200,768 | 2,105,867,438 |
| 24h | Map | 2,419.249 ms | 2,558.090 ms | 13,392.625 ms | 101.023 MiB | 28,800,000 | 8,422,571,520 |
| 24h | Canonical hash | 3,597.354 ms | 3,685.710 ms | 21,938.484 ms | 126.788 MiB | 28,800,000 | 8,422,571,520 |

The 24-hour paired canonical-hash/Map wall ratio had median 1.4740, p95 1.5772,
and range 1.4285–1.5772. Canonical hashing was therefore 47.4% slower by paired
median, used 64% more server CPU, increased peak memory, and worsened p95. The
Phase 6 decision is to keep exact direct grouping by projected `Map`. Both
variants remained far inside 30 seconds/2 GiB, so this evidence does not
justify a materialized view. Absolute latency remains hardware-specific and is
not a product SLO.

For a shorter development run with the same fixture assertions:

```sh
BAYOU_RUN_CLICKHOUSE_BENCH=1 \
  cargo bench --locked -p bayou-bench --bench query_projection -- \
  --series 256 --samples 1
```

### Phase 6 authenticated endpoint capacity

`just benchmark-query-capacity` runs the workload frozen in `architecture/storage.md`: 1,000 full-label series, three compatible versions, 24 hours of 30-second buckets, and 24 retained hourly parts per version (8.64 million rows). It validates exact totals, the 1,000-series boundary, history cardinality, and p50/p99/p999 against the DDSketch 1% relative-error contract before timing. Seven query shapes then run as five waves of four concurrent authenticated clients through `/api/query/v1` under its production 10-second/256-MiB limits. The output records per-shape wall p50/p95/worst and failures plus ClickHouse rows, bytes, and peak memory in `target/benchmark-results/query-capacity-local.json`.

This long operator run is deliberately absent from normal CI. Any failure, p95/worst at or above 10 seconds, or peak memory above 256 MiB exits non-zero and changes the evidence decision to `base-table-missed-budget-evaluate-rollup`; only that result triggers a hot-rollup candidate experiment.

Both commands reach the real `server-only` ClickHouse client, so they run under
`bun --conditions react-server`.

### Derived-metrics statement-shape proof

`just benchmark-derived-query-capacity` runs the `specs/derived-metrics.md` §16
gate: it prototypes two bounded ClickHouse statement shapes for a derived metric
— per-input subqueries and one shared physical scan — proves them semantically
equivalent, then measures both at two, four, and eight inputs and applies a
deterministic selection rule. It runs the Rust harness
(`query_projection --derived-inputs 2,4,8`) and then the TypeScript
client-boundary harness (`query-capacity.ts --derived-proof`), writing
`target/benchmark-results/derived-query-shapes-local.json` and
`derived-query-capacity-local.json`.

Both harnesses load the slot, cardinality, distribution, and formula matrix from
`crates/bayou-bench/fixtures/derived-query-proof.json`; neither keeps a private
copy, because their shared cells are meant to be comparable. The decision
fixture is seven sources × 10,000 series × 2,880 30-second buckets — 201.6
million rows and roughly 100 minutes of untimed setup per harness.

Correctness runs before any timing and exits non-zero on failure: every semantic
fixture (renamed mapping, broadcast, rolled-up labels, omit versus zero, safe
division, epoch-LCM bucketing, filter propagation, join-key encoding, response
serialization), per-slot join-key uniqueness, `final_rows <= driver_rows`, and
byte-identical ordered results between the two candidates. A candidate that
cannot execute within the production 10-second/256-MiB bounds is recorded as a
*measured rejection* with the server's own error text and the matrix continues —
that is evidence, not a harness failure. The harness's own verification queries
deliberately run unbounded, so "we could not verify this cell" never masquerades
as "this candidate failed".

`join_use_nulls = 1` is correctness rather than tuning here: with it off, an
unmatched `LEFT JOIN` reads as Float64 zero and the per-input candidate emits a
point that should not exist.

A fast development run reproduces every semantic fixture and the full rejection
matrix but is **not** decision evidence; each result file records its effective
series per source so the two cannot be confused:

```sh
just benchmark-derived-query-capacity series="1500"
```

The pure generator and selection-rule assertions need no stack:

```sh
cd apps/web && bun test scripts/derived-query-proof.test.ts
```

The proof harness is **retained** rather than deleted now that production ships
its own builder. Its 50 assertions still cover things the production tests do
not and should not: the eliminated shared-scan candidate, the deterministic
selection rule, and the evidence SQL (baseline read rows, per-slot join-key
uniqueness, the driver key set). Delete it only when a coverage-by-coverage
comparison shows nothing unique remains.

### Derived-metrics shipping capacity

`just benchmark-derived-query-shipping-capacity` is an **optional operator
diagnostic**, not a shipping gate. It measures the production
`buildDerivedQuery` under `DERIVED_CLICKHOUSE_BUDGET` (512 MiB,
`join_use_nulls`, external group-by and sort spilling at half the ceiling) with
1,000 raw series/source across the 1h/6h/24h × 2/4/8-input matrix. It takes one
warmup and five samples per cell, then writes
`target/benchmark-results/derived-query-shipping-capacity-local.json`.

Its `scale.kind: "shipping_capacity"` record identifies diagnostic evidence;
it does **not** authorize a derived-specific operand/range promise, set a
release condition, or require a production-class host. The 10,000-series
`isDecisionScale` flag belongs only to the closed shape-selection evidence.

The 2026-08-02 study is reported in
[`benchmarks/derived-metrics-query-2026-08-02.md`](./benchmarks/derived-metrics-query-2026-08-02.md).
Its peak-memory result justified the 512-MiB configuration; its laptop
wall-clock result is directional only.

Narrower runs while working on something specific:

```sh
# One crate's integration tests.
cargo test -p bayou-clickhouse --test write_path -- --include-ignored

# One test by name.
cargo test --workspace -- --include-ignored ingest_writes_an_aggregate_row

# Unit tests only — no stack required. Integration tests report as "ignored".
cargo test --workspace
```

Inspecting what a test left behind, when one fails:

```sh
docker compose -f docker/compose.yaml exec clickhouse \
  clickhouse-client --user bayoudb --password bayoudb_dev_password \
  --query "SELECT name FROM system.databases WHERE startsWith(name, 'bayou_test_')"
```

## Cleaning up

`Drop` handles teardown in the normal case. It does not run when a test process
is killed with `SIGKILL` or aborts, so leaked `bayou_test_*` databases are
possible. They are harmless — each is a few hundred bytes of metadata plus
whatever rows the test wrote — but they accumulate.

```sh
just test-clean   # drops every bayou_test_* database on both servers
```

`just reset` (stop the stack and delete `docker/data/`) is the bigger hammer and
also clears them.

## Sample TTL operations

`expires_at` is the eligibility time, not a synchronous deletion guarantee.
ClickHouse removes expired rows during merges. The Phase 5 objective is that no
row remains more than 24 hours beyond expiry. Monitor each deployment with a
bounded count query and alert when it is non-zero:

```sql
SELECT count() AS overdue_samples
FROM event_key_samples
WHERE expires_at < now64(3) - INTERVAL 24 HOUR;
```

For diagnosis, inspect the oldest overdue expiry without returning payloads:

```sql
SELECT min(expires_at) AS oldest_overdue_expiry
FROM event_key_samples
WHERE expires_at < now64(3) - INTERVAL 24 HOUR;
```

Keep row-level TTL deletion enabled and tune `merge_with_ttl_timeout` if this
objective is missed. Do not enable `ttl_only_drop_parts`: one part can contain
several scopes and expiry times. CI verifies the table TTL expression and exact
per-row expiry; it intentionally does not wait for background merges.

## Series ranking

`cd apps/web && bun test ./integration/query-ranking.live.ts` exercises Top/Bottom
selection through authenticated APIs against isolated databases. It covers 1,200
candidates, full histories and sampling, percentile group preservation, weighted
range scores, ties, missing formula values, saved/ad-hoc equations, filters,
offsets, empty results, and limits. It is included in `test:integration`.

The Grafana [runtime acceptance](../apps/grafana-datasource/README.md#top--bottom-groups)
checks controls, invalid/custom counts, automatic formula updates, actual selected
values, and save/reload, using the just-built plugin in real Grafana.

## CI

`cd apps/web && bun test ./integration/query-sampling.live.ts` checks opt-in
LTTB through authenticated requests against isolated databases. It covers
results larger than the unsampled point limit, total/per-series budgets, gaps,
endpoints, small-result passthrough, percentile identity, offsets, and saved/
ad-hoc equations. It is included in `test:integration`. Grafana tests cover
Max data points propagation, Auto/Off persistence, range exclusion, explicit
gap markers, and sampling notices. Production-path benchmark results are in
[`benchmarks/chart-sampling-2026-10-15.md`](benchmarks/chart-sampling-2026-10-15.md).

`cd apps/web && bun test ./integration/query-offset.live.ts` checks time offsets
through authenticated base, chart-equation, saved-equation, and draft-preview
requests against isolated Postgres and ClickHouse databases. It covers shifted
half-open bounds, alignment before coarsening, range stats, missing history,
combined offsets, stored-resolution validation, and historical bucket completion.
It runs in `test:integration`; Grafana tests cover duration controls, persistence,
variables, legends, and offset-aware label discovery.

`cd apps/web && bun test ./integration/query-range.live.ts` exercises whole-range
stats with isolated databases and the real authenticated Query API. It verifies
unequal-population averages, merged percentiles and distinct counts, non-aligned
range bounds, grouping/filtering, empty reads, result limits, saved/ad-hoc
equations, and unfinished-bucket exclusion. It is included in `test:integration`.

`.github/workflows/ci.yml` mirrors the above exactly:

- The **`rust`** job runs `cargo fmt --all -- --check`, `cargo clippy --workspace
  --all-targets --locked -- -D warnings`, and `cargo test --workspace --locked`
  with no databases attached. It must stay that way: if a unit test starts
  needing a database, it was misfiled.
- The **`web`** job runs `bun run typecheck`, `bun run lint`, and `bun run test`
  with no databases attached.
- The **`integration`** job attaches ClickHouse and Postgres as GitHub Actions
  **service containers**, pinned to the same tags as `docker/compose.yaml`
  (`clickhouse/clickhouse-server:26.9.19.9-alpine`, `postgres:18.4-alpine`),
  published on the same ports, with the same credentials. It runs both
  `cargo test --workspace -- --include-ignored` and the Phase 4+5 full-stack
  acceptance. Because ports and credentials match local defaults, test code
  needs no CI-specific branch. The integration job installs the Playwright-
  managed Chromium build, runs `bun run test:acceptance` so the pasted-JSON Phase 4, stored-sample Phase 5,
  and ingest overview Phase 6 modes execute independently. The web job also runs the
  Grafana datasource typecheck, unit tests, and package build. CI uploads retained
  traces/screenshots only when acceptance fails.

Service containers are the CI expression of "a shared stack that already
exists": GitHub starts them before the job and waits on their health checks,
which is precisely the role `just up` plays locally. `BAYOU_TEST_RUN_ID` is set
from the workflow run id and attempt number so concurrent jobs on a
self-hosted runner cannot collide.

If the image tags in `docker/compose.yaml` change, **the workflow must change
with them.** They are pinned in two places and there is no mechanism enforcing
that they agree — check both.

## Rules for test authors

- A test that touches a database creates its own via `bayou-testkit`. It never
  connects to `bayoudb`, and it never assumes an empty table it did not create.
  `bayoudb.metrics` holds rows from earlier manual work; if a test's result
  depends on that, the test is wrong.
- A test that does not touch a database does not get `#[ignore]`, and lives in
  `src/` under `#[cfg(test)]`, not in `tests/`.
- Assert against ClickHouse by reading back through the same query shape the
  product uses (`-Merge` over the aggregate states), not by peeking at raw
  parts. Aggregate-state columns are not meaningfully comparable pre-merge.
- Default inserts and explicit `ack=committed` use `async_insert` with
  `wait_for_async_insert=1`, so a successful insert is durable and queryable —
  do not add sleeps or retry loops to wait for a row. Explicit `ack=buffered`
  fixtures instead poll or run `SYSTEM FLUSH ASYNC INSERT QUEUE` before reading
  storage: their successful response proves only ClickHouse buffering.
- Never `--test-threads=1` to fix a flake. A flake under parallelism means two
  tests are sharing state they should not be; find the shared thing.

## Grafana alerting

`cd apps/grafana-datasource && bun run check` includes Go backend tests and vet,
the existing TypeScript suites, and native backend packaging for Linux amd64
and arm64. Install the version in `apps/grafana-datasource/.go-version`. The web
suite tests the authenticated Grafana adapter, target validation, shared request
semantics, unsampled evaluation, and unique measurement/version labels.

For real scheduled evaluation, build the plugin, unpack Grafana 12.4.6, then run
from `apps/web`:

```sh
GRAFANA_HOME=/path/to/grafana-12.4.6 bun ../grafana-datasource/scripts/alerting-live.mjs
```

This uses `FullStackFixture` databases and isolated Grafana paths/port. It checks
queries through Grafana's native `QueryData` RPC and observes scheduled firing
and resolution at a local webhook, with no browser or existing Grafana changes.
Evidence: `target/benchmark-results/grafana-alerting.json`.

## Query analysis

`cd apps/web && bun test ./integration/query-analysis.sql.live.ts
./integration/query-analysis.live.ts` verifies all analysis operations and TopK
against isolated ClickHouse databases, then checks authenticated API/Grafana
adapter parity with real Postgres metadata. Coverage includes interleaved inserts,
rollups, tenant scope, offsets, sparse and constant inputs, invalid SLO counts,
zero denominators, approximate-count metadata, and incomplete historical states
before/after merge. Both files run in `test:integration`. The storage migration
suite also verifies interrupted v4→v5 upgrades and preserved completeness.

Whole-range set coverage includes the same metric with independent day offsets,
cross-bucket membership, duplicate IDs, grouped and ungrouped stats, asymmetric
intersection ratios, disjoint sets, absent inputs, empty reference sketches, and
percentage units through the authenticated Grafana alert adapter.

The plugin's `scripts/analysis-live.mjs` exercises real Grafana editor controls,
five panel modes, automatic updates, and save/reload using the built local bundle.
See the [plugin README](../apps/grafana-datasource/README.md#analysis-and-string-insights)
for its command and generated evidence location.


## Equation composer

`BAYOU_ACCEPTANCE_PHASE=derived-authoring bun run test:browser integration/browser/derived-authoring.pw.ts`
checks the Compose/Review journey on desktop and phone widths, multiline-editor
completion, source filters, alignment, publication, whole-range preview rollups,
and live trend/correlation/SLO analysis. Set analysis verifies independent offsets,
whole-range intersection counts, and intersection ratios through the composer.
It uses isolated FullStackFixture databases.
`lib/ui/equation-analysis.test.ts` covers input selection, pinned versions, per-input
filters and offsets, grouping, aggregate/type compatibility, identity domains,
thresholds and objectives. `components/console/use-equation-preview.test.tsx`
checks coalescing, cancellation, and stale-response rejection even when a transport
ignores abort. Chart tests preserve gaps without fabricating values.

### Saved analysis composition

The query-analysis SQL suite also exercises composed set/SLO arithmetic in both
modes, scalar trend/correlation at explicit sample intervals, trend lines, renamed
dimensions, coarser broadcasts, query filters, offsets, tenant isolation, missing
counterparts, preview evidence, invalid/incomplete states, and eight calculation
nodes in one statement. The API suite publishes/reopens/updates definitions in
Postgres, checks no-op saves and historical versions, source review, public
metadata, and Query API/Grafana alert parity.

The derived-authoring browser journey promotes a whole-range analysis, renames its
operand, combines it with arithmetic, previews, publishes, and reopens it. It
checks mobile overflow and that an untouched reopen does not announce a new
version. Calculation unit tests cover strict transport, limits, type/group/shape
validation, transitive source use, source removal, and JSONB-stable signatures.

## gRPC and producer SDKs

The [Python guide](../sdks/python/README.md) and [TypeScript guide](../sdks/typescript/README.md) also supply the package documentation and public SDK pages. When changing producer behavior, update the relevant guide and [shared contract](grpc.md). Build the site with `(cd apps/site && bun install --frozen-lockfile && bun run build)` and check `/docs/grpc/`, `/docs/python/` and `/docs/typescript/`.

Use Python 3.10+, Node.js 22+, OpenSSL 3, the pinned Bun version and a running local ClickHouse service. From the repository root:

```sh
python -m venv sdks/python/.venv
. sdks/python/.venv/bin/activate
python -m pip install './sdks/python[dev,notebook]' -c notebooks/requirements.txt
(cd sdks/typescript && bun install --frozen-lockfile)
cargo test --locked -p bayou-engine --test grpc -- --include-ignored
cargo build --locked --example sdk_fixture
python sdks/run.py
```

The fixture binds an ephemeral loopback port, creates a test database and drops it on EOF. Both SDKs use the same conformance events. A loopback proxy with a temporary private CA verifies TLS trust and rejection. The runner expects Cargo's default target directory. For throughput measurements see the [gRPC benchmark](benchmarks/grpc.md).

Rust uses a vendored protoc during compilation. The TypeScript build copies the canonical schema into the package for loading by grpc-js. After changing the wire contract regenerate Python with the pinned development tool:

```sh
python -m grpc_tools.protoc -Ibayoudb=proto/bayou/ingest/v1 --python_out=sdks/python proto/bayou/ingest/v1/ingest.proto
```

Before a release, update each package's version, run conformance and check the wheel and tarball in a clean environment. Build with `python -m build --wheel sdks/python` and `(cd sdks/typescript && bun run build && npm pack)`. Verify registry name ownership and credentials before publishing the inspected artifacts to PyPI and npm. CI only builds and tests packages.

### Native queries

With the SDK development dependencies installed, run `sh sdks/generate-query.sh`
to regenerate the Python package bindings and shared TypeScript sources.
CI checks for drift. Build the Node SDK with `(cd sdks/typescript && bun run build)`.
With the databases running and the Python environment active, run
`(cd apps/web && BAYOU_SDK_PYTHON=python bun test ./integration/query-grpc.live.ts)`
to compare REST and gRPC and exercise both SDKs against the same temporary catalog.
Without that environment variable the transport checks run alone.

Run `(cd apps/web && bun test lib/grpc)` for the Hegel adapter properties
and scale checks. Run `python sdks/run.py` from the repository root for
both SDK suites. The runner passes its Python interpreter to the Node tests
so the same generated streams exercise TypeScript and both Python readers.
The properties use 2,000 cases each, including malformed streams and
terminal failures. The live tenancy suite checks isolation across RPCs.
