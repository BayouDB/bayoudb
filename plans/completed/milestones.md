# Completed initiatives

Compact milestone record. Design rationale lives in `docs/architecture/`; detailed
progress lives in Git history. This file is an index of what each shipped
phase delivered — not a changelog.

Everything below is complete and green. The one open work item — re-baselining
acceptance to the console DOM — is in `plans/active/`.

## Phase 0 — Foundations

Toolchain pin, Cargo workspace, Next.js app, Docker Compose (ClickHouse +
Postgres), `just bootstrap`, shared-stack test strategy, CI, README. A fresh
clone reaches a running stack by following the README; CI is green.

## Phase 1 — Walking skeleton

`metrics` `AggregatingMergeTree` ordered by `(tenant_id, metric_id,
bucket_ts, label_hash)` (128-bit `label_hash`, `Map` labels, numeric + string
aggregate-state columns); `quantilesDD` at relative accuracy 0.01 (`bayou_clickhouse::QuantileAccuracy`); partition-aware `async_insert` write path
with per-group acknowledgement; axum `POST /ingest` (body as `Bytes`, parsed
explicitly); partial-failure response (`event_must_be_object`); 16 MiB body /
10,000-event caps; end-to-end integration test; baseline in-process benchmark.
Done when: `curl` an event, read the aggregate back out of ClickHouse.

## Phase 2 — Definitions, Postgres, and Sync

Drizzle + `definitions` table + monotonic `snapshot_version`; logical/data
version UUIDs, ClickHouse `metric_id` as `UUID`; engine service credential;
`GET /api/engine/snapshot` with ETag/304; jittered polling; atomic index swap;
stale-index tolerance; Zen via `zen-expression` (AOT-compiled at snapshot
load); `RawValue` boundary parse; per-element `Variable` conversion and
`numeric_out_of_range`; typed reads out of `Variable` (`arbitrary_precision`
defense in depth); filters; STRING/NUMERIC value types; granularity presets;
hashed ingestion API keys; narrowed write-error surface
(`error_kind` + `retryable`); constrained lifecycle mutations with a Postgres
trigger; hardened snapshot transport (no redirects, finite bounds, monotonic
install-time recheck, trusted-TLS-proxy mode for non-loopback binds); live
snapshot-mutation acceptance. Done when: a definition produces metrics within
one poll interval with no restart.

## Phase 3 — Descriptors and the index

`descriptors` table + many-to-many associations (snapshot schema v2); exact
typed conjunctive selectors; definition-version extraction contract; inverted
selector index (O(1) descriptor→definitions, O(k) matching); dedupe by
definition ID; 128-bit `label_hash`; per-definition timestamp sourcing (epoch
s/millis, ISO 8601) and parse-failure policy; isolated `ingest/parse`
benchmark retained; index-age instrumentation; 1,000-definition acceptance
(k=100, exactly one descriptor; overlap fixture proves once-only evaluation).

## Phase 4 — Authoring UI

UI auth (signed cookie, capability principal, same-origin mutations,
deployment-wide progressive lockout); descriptor + definition CRUD; Zen
intellisense with inline diagnostics; extraction preview against pasted JSON;
API-key management; definition lifecycle (disable, soft-delete, breaking edits
mint a version). Closure sequence `P4-A`…`P4-D`: extracted live-process
fixture, narrow collection-activity route (`hasRows`/`rowCount`/`latestBucket`),
arrival-state rendering + checked-in Chromium journey, reproducible
Node-hosted Chromium CI. Closed on CI.

## Phase 5 — Event sampling

Additive snapshot-v2 sampling config; engine snapshot consumption; ClickHouse
`event_key_samples` (`ReplacingMergeTree(sampled_at)`, row TTL, exact
raw-payload/scope/expiry round trips via a separate `SampleWriter`);
hot-path sampling (best-effort, independent of metric acknowledgement, 1 MiB
eligibility, 512-combination cap, conditional reservation release); authorized
bounded reads with explicit capabilities; sampling UI with real-sample
preview; reproducible acceptance. Packages `P5-A`…`P5-G` accepted.

## Phase 6 — Query API and Grafana

Projected-Map grouping benchmark settled (direct `mapFilter` grouping, 1.474×
faster than canonical hashing); frozen `POST /api/query/v1` contract;
`/api/query/v1/metadata` discovery; consolidated server-only ClickHouse
transport; pure contract + metadata resolution + parameterized SQL; live
correctness by shape; authenticated endpoint with browser `queries:read` and
revocable `byq_` machine credentials, stable sanitized envelopes;
data-browser charting; capacity study (8.64M rows, 7 shapes, 4 clients, zero
failures — no hot-rollup view justified); Grafana datasource with live
acceptance. Closed.

## Phase 7 — AI-assisted recommendations

Default-off unmatched/per-descriptor AI consent with explicit disclosure;
immutable-proposal/audit columns with a one-way terminal trigger; deterministic
grounding (`lossless-json`, values beyond 2^53, 96-bit Decimal max, scale 28);
finite injectable two-slot provider port (OpenRouter, ZDR/data-collection-deny);
durable leased runner (heartbeat, pre-egress fencing, consent locks through
dispatch, claim-ticks-across-replicas); generators; human workflow (409 on
spoofed semantics, rollback on mismatch, terminal-transition rejection);
acceptance + ops docs in `docs/recommendations.md`. Accepted now that Phase 6
is closed.

## Phase 8 — Product experience

Sample-forward demo (newest retained sample auto-selected, full payload
immediately); visual Grafana query builder (discovery-backed, no UUID/JSON/free
inputs); dark responsive control-plane visual system. Complete.

## Phase 9 — Control-plane console (implementation complete; acceptance re-baseline pending)

See `plans/active/console-rebaseline-acceptance.md`. Key selectors, the event
catalog, the console shell, the catalog/descriptor/metric wizards, the operate
views, index bindings, and the correct authoring sequence are all shipped and
green. Only `P9-I` (re-baseline the Playwright journeys and component tests to
the console DOM, then verify end to end) remains.

## Phase 10 — Grafana panel parity

Multi-function targets; metric catalog (Combobox fast path + `Drawer` reading
path); repaired filter row; compact inline layout; set-membership filters
(`in`/`not_in`/`not_like`, `hasAny` granule skipping); cache-busting build
metadata tied to the bundle digest; per-function arguments (`BayouFunction` =
`BayouAggregation & { groupBy? }`); emptied-function selection as a "No data"
state rather than a refused click. Complete.

## Derived metrics

Immutable derived definitions, dependency-aware source discovery, one bounded
ClickHouse statement, guided console authoring, and Grafana parity. Per-input
subqueries are the measured shape; the 512-MiB derived budget and spill
thresholds ship. The shipping-capacity harness remains an optional diagnostic,
not a representative-hardware release gate. Complete.

## Hosted MCP control plane

Better Auth browser sessions and OAuth 2.1 authorization; CIMD client metadata,
S256 PKCE, resource-bound five-minute JWT access tokens, rotating refresh
tokens, durable consent, discovery, and connected-client revocation. One
stateless `2026-07-28` Streamable HTTP endpoint publishes 25 scope-gated Catalog
Operator tools for bounded reads, queries, previews, and revision-checked
base/derived/descriptor/sampling writes. Legacy MCP, delete operations, DCR,
ingestion keys, AI controls, resources, and prompts are absent. Complete.

## Control-plane RBAC

Provider-neutral Better Auth sessions with administrator-managed local users,
immutable Administrator and custom role grants, all/selected namespace scope,
same-role permission checks, required first-login password changes, disabled
users, and session-generation invalidation. Migration `0019_control_plane_rbac`
adds the Postgres authorization graph and lockout/session lineage state.
Namespace-aware control, query, metadata, MCP, and console surfaces are live;
deployment-wide machine and engine credentials remain disjoint. Complete.

## Runtime ClickHouse configuration

Administrator setup, safe runtime schema initialization, encrypted Postgres
credentials, snapshot v4 and engine readiness/recovery; seed-only demo setup.
One deployment binding with separate connection identity prepares future
organization ownership and multiple stores. See `runtime-clickhouse.md`.

## Organization multi-tenancy

Better Auth organizations and membership-bound browser/MCP access, tenant-scoped
roles and machine keys, Postgres RLS, tenant engine schedules, and ClickHouse metric
and sample isolation. Default-organization bootstrap supports self-hosted/demo mode;
shared-infrastructure organizations support future SaaS. See `multi-tenancy.md`.

## Cross-cutting — observability and performance

OTel `MetricsLayer` seam (off unless `OTEL_EXPORTER_OTLP_ENDPOINT` set);
events/accepted/rejected, definitions-evaluated, filter pass/skip, extraction
failures, write latency/group submission, index age, sample write rate,
unmatched-event rate; ClickStack rejected as default backend (pinned collector
→ separate `otel` DB); dogfood self-ingest with recursion suppression; CI
benchmark gate (deterministic release-mode parse/extract + AOT only) plus a
separate non-gating live `POST→ack` harness; workload-specific targets
(1,500 events/s/node, 1M evaluations/s/core, <500 ms queryable p95) with
reference evidence. Hazards (cardinality, duplicate inflation, unbounded late
arrival) documented in `README.md` and `docs/architecture/operations.md` § *Knowingly shipping without*.

## Tied plan

- `metrics-aggregate-vocabulary.md` — adding `first`/`last`/`variance`/`stddev`
  and swapping `str_uniq` → `uniqCombined(14)` (migrations 0011–0017).