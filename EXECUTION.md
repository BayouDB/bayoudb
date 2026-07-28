# BayouDB — Execution Plan

Working checklist derived from [plan.md](./plan.md). **This document tracks *what* and *when*; `plan.md` holds the *why*.** Don't duplicate rationale here — link to the relevant section instead.

## Start here (new session)

1. **Read [plan.md](./plan.md) in full.** It is long, but the execution tasks below assume it. Do not start from this file alone.
2. Find the **first unchecked box**, working top to bottom. Phases are strictly ordered; tasks within a phase usually are not.
3. Check the **[Decisions Still Needed](#decisions-still-needed)** table for anything the current phase forces. Decide it *before* writing code that depends on it, and record the outcome in the Decision Log.
4. Confirm the local stack is up (`docker/compose.yaml`) — most tasks past Phase 0 need ClickHouse and Postgres running.

## How to work this plan

- **One task per session** where possible. Tasks are sized to be a single focused unit of work.
- **Check the box when the task's "done when" is actually true**, not when the code is written.
- Each session gets its own GitButler branch. Do not modify another agent's in-flight work. See [Version Control](./plan.md#version-control).
- If a task turns out to be wrong, or reveals a decision the plan doesn't cover, **update `plan.md` first** and note it in the Decision Log below. Plans that drift from reality stop being useful.
- Phases are ordered as a **vertical slice**: every phase ends with a system that runs end to end, just more capable than the last. Resist finishing a module "properly" ahead of its phase.

## Repo layout

```
bayoudb/
├─ Cargo.toml            # workspace root
├─ crates/
│   ├─ bayou-engine/      # bin: ingest server
│   ├─ bayou-core/        # lib: index, descriptors, extraction, buckets
│   ├─ bayou-clickhouse/  # lib: write path
│   └─ bayou-bench/       # benchmark harnesses
├─ apps/
│   └─ web/               # Next.js — UI + API routes
├─ docker/
│   └─ compose.yaml       # ClickHouse + Postgres
├─ plan.md                # design & rationale
└─ EXECUTION.md           # this file
```

Stack decisions already made: **Rust** engine on **axum**, **Next.js** frontend, **Drizzle** for Postgres, **ClickHouse** analytical store, **Zen** rule engine, **OpenRouter** via a provider-portable AI SDK.

---

## Phase 0 — Foundations

Scaffolding only. No behavior.

- [x] **Pin toolchain versions first** and record them here, so later sessions don't diverge: `rust-toolchain.toml`, Node version (`.nvmrc`), ClickHouse image tag, Postgres image tag. Any recent stable is fine — the point is that it is written down, not which one.
- [x] **Cargo workspace** — root `Cargo.toml` with the four crates stubbed and building.
- [x] **Next.js app** at `apps/web`, building and serving a placeholder page.
- [x] **Docker Compose** — ClickHouse + Postgres, pinned tags, persistent volumes.
- [x] **Dev bootstrap** — one documented command brings the whole stack up locally.
- [x] **Test strategy** — how integration tests get their ClickHouse and Postgres (shared compose stack vs. per-run containers), and how they are isolated from each other. Decide once; every later phase depends on it.
- [x] **CI** — `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test`; `tsc --noEmit` and lint for the web app.
- [x] **README** — what BayouDB is, how to run it, where the plans live.

**Done when:** a fresh clone reaches a running local stack by following the README, and CI is green.

---

## Phase 1 — Walking Skeleton

The thinnest possible end-to-end path: `POST` an event, get a row into ClickHouse, read it back. One hardcoded extraction rule. No Postgres, no descriptors, no UI.

This phase deliberately front-loads the **ClickHouse schema**, because it is the single most expensive thing to change later.

- [x] **ClickHouse metrics table migration.** `AggregatingMergeTree`, ordered by `(tenant_id, metric_id, bucket_ts, label_hash)`. `tenant_id` constant — see [Tenancy](./plan.md#tenancy). Labels as `Map(String,String)`. Numeric *and* string aggregate-state columns present per [Static Schema](./plan.md#static-schema-not-per-metric-ddl).
- [x] **Pick the percentile sketch** — `quantilesDD` or `quantilesTDigest`. Record the choice and reasoning in plan.md. See [Required Query Shapes](./plan.md#required-query-shapes).
- [x] **`label_hash` is 128-bit.** Collisions silently merge unrelated series — correctness, not performance. See [What label_hash Is Actually For](./plan.md#what-label_hash-is-actually-for).
- [x] **`bayou-clickhouse`** — partition-aware write path using `async_insert` with `wait_for_async_insert=1`. Chunk rows into single-partition groups below the configured single-block limits and retain each group's acknowledgement. Non-blocking IO.
- [x] **`bayou-engine`** — `axum` server exposing `POST /ingest`, accepting one JSON object or an array of JSON objects per [Event Model](./plan.md#event-model). Body taken as `Bytes` and parsed explicitly, **not** via the `Json<T>` extractor, so the parse stays benchmarkable and swappable.
- [x] **Validation response** — reject an unparseable body as a whole; filter non-object array elements and report them by index with stable reason codes. `event_must_be_object` is the only code this phase produces. See [Partial Failure](./plan.md#partial-failure).
- [x] **Write-group response** — report committed and retryable single-partition/single-block groups with originating event indices. Return `207 Multi-Status` after partial commit, never request-wide rollback; test a failure after an earlier group acknowledgement and document duplicate risk when one source event spans groups.
- [x] **Raise the request body limit** — axum defaults to 2MB and producers are advised to batch.
- [x] **Zen's Rust API takes an owned `Variable`, not `serde_json::Value`.** When Zen arrives in Phase 2, deserialize elements straight into `Variable` — going via `serde_json::Value` measured 11.9% slower. A `sonic-rs`/`simd-json` swap measured +0.2% / −1.4%, so it is ruled out rather than deferred. This phase's hardcoded extraction needs `serde_json` only and takes **no Zen dependency**. See [Engine / Core](./plan.md#engine--core).
- [x] **`bayou-core`** — hardcoded extraction: one JSON path → numeric value. Timestamp from wall clock, rounded to a fixed 30s bucket.
- [x] **ClickHouse errors are explicit** — `5xx` when nothing committed, partial-write response when only some write groups committed. No buffering, no silent drops.
- [x] **End-to-end integration test** — POST an event, then `SELECT` and assert the aggregate state contains it. Shared fixtures and harness live in **`bayou-testkit`**, the standing test-support crate every later phase builds on rather than re-copying — see `docs/testing.md`.
- [x] **Baseline benchmark** in `bayou-bench` — the in-process single-event path (parse → extract → row construction), **excluding** the ClickHouse write and its acknowledgement. Narrowed deliberately: a number whose variance is dominated by a database flush cannot gate a regression. Establishes the number everything later is measured against.

**Done when:** `curl` a JSON event at the engine, then read the aggregated value back out of ClickHouse via SQL.

---

## Phase 2 — Definitions, Postgres, and Sync

Replace the hardcoded rule with real definitions fetched from the frontend API. Engine still has no descriptors — every definition runs on every event.

- [x] **Drizzle setup** + first migration: `definitions` table and singleton monotonic `snapshot_version`. All snapshot-bearing mutations use one helper that bumps the version in the same transaction.
- [x] **Gate — confirm ClickHouse's `metric_id` type against the identity scheme settled above, *before the first production write*.** Settled as the UUID of one data-compatible definition version and corrected from `String` to `UUID` in both ClickHouse tables while development data is disposable. The Rust domain type and RowBinary encoder enforce the same fixed width; a live ClickHouse round trip verifies its UUID byte order. Existing tables must be recreated because `IF NOT EXISTS` does not retrofit this sort-key type.
- [x] **Engine service credential** — provision a deployment-scoped sync secret outside the snapshot, require it as a bearer credential over TLS, and test rejection before any snapshot read. Browser/UI auth is separate.
- [x] **`GET /api/engine/snapshot`** endpoint on Next.js, with ETag and `304` support. Read the global version and matching full snapshot consistently; version every serialized component, including descriptors, sampling config, and ingestion-key add/revoke as those tables arrive.
- [x] **Snapshot polling** in the engine — 5–10s interval with jitter, `304` handling. See [Definition Sync](./plan.md#definition-sync).
- [x] **Atomic index swap** — build the new index fully, then swap. Never serve a half-built index.
- [x] **Stale-index tolerance** — API unavailable means keep serving last-known-good and keep ingesting.
- [x] **Zen integration** in `bayou-core` via `zen-expression` (**not** `zen-engine` — see [Metric Definitions](./plan.md#metric-definitions)), with rules **AOT-compiled at snapshot load** into `Arc<Expression<_>>`, never per event.
- [x] **Boundary parse with `RawValue`** — parse the body's array shell into raw per-element slices (`serde_json::value::RawValue`) instead of one whole-body `serde_json::Value`, so a number no representation can hold rejects **only its own element**, with `numeric_out_of_range`, and the rest of the batch proceeds. **This is what finally satisfies the per-element contract for numeric failures.** Phase 1 parses the whole body as `serde_json::Value`, which rejects numbers beyond `f64` at parse time — verified live, one `1e400` among 10,000 events fails all 10,000 with `body_not_json`. See [Partial Failure](./plan.md#partial-failure).
- [x] **`Variable` conversion, per element** — converting events into Zen's `Variable` arrives with this phase, and introduces the `numeric_out_of_range` rejection path (a number too large *or* too small for `Decimal`). Convert each array element individually; never the whole array as one `Vec<Variable>`, which would fail the entire body on one bad number. Add the code to the validation response here. See [Partial Failure](./plan.md#partial-failure).
- [x] **Read extracted values out of `Variable` as typed values**, never via serde serialization — default features render `42.5` as `42`. Enable `arbitrary_precision` as defense in depth. See [Metric Definitions](./plan.md#metric-definitions).
- [x] **Filters** — boolean Zen condition gates extraction.
- [x] **Value types** — STRING and NUMERIC, routed to the right aggregate columns.
- [x] **Granularity per definition**, with the preset durations from [Granularity & Timestamps](./plan.md#granularity--timestamps). Engine rounds before writing.
- [x] **API keys** — table, hashed storage, delivered in the snapshot; engine validates locally. Add/revoke bumps `snapshot_version` transactionally. See [Ingestion Auth](./plan.md#ingestion-auth).
- [x] **Narrow the client-visible write error** — reduce the per-group `error` field to `error_kind` plus `retryable`, keeping the verbatim ClickHouse message operator-side in logs. Ships **with the API-key task above**, not independently of it: Phase 1 returns the ClickHouse error verbatim — host, port, database, table, column list, no credentials since basic auth is header-borne — which is acceptable on a loopback default precisely because there is no auth boundary and so no untrusted audience. The moment one exists, the audience for that string changes.
- [x] **Benchmark:** AOT-compiled vs interpreted Zen evaluation. The isolated harness compiles outside the measured AOT loop and uses the identical source and pre-built `Variable` in both cases; on Apple M1, AOT measured ~49.6 ns versus ~93.6 ns interpreted (1.9× faster).
- [x] **Constrained definition lifecycle mutations** — create/non-breaking/breaking operations all use the snapshot transaction helper; Postgres rejects in-place changes to identity-breaking fields, and a live database test proves breaking edits mint a fresh metric UUID.
- [x] **Harden snapshot transport and replacement** — redirects disabled, finite connect/request timeouts, 16 MiB response cap, redacted credential debug output, and monotonic install-time version recheck. Non-loopback ingestion binds require explicit trusted TLS termination.
- [x] **Investigate path-aware `DeserializeSeed`.** Closed for the unrestricted Zen rule model: dynamic object access/comprehensions prevent sound static dependency extraction, so pruning fields would change semantics. Full `Variable` construction remains the correct path unless Zen gains authoritative dependency metadata or the rule language is deliberately restricted.
- [x] **Automated Phase 2 done-when path** — the shared-stack live suite creates isolated Postgres/ClickHouse databases, mutates a definition and key transactionally, serves them through the real Next.js route, waits for engine polling, ingests without restart, and asserts the ClickHouse aggregate. CI runs it.

**Done when:** a definition written through the transactional metadata mutation helper starts producing metrics within one poll interval, with no engine restart — **and** the boundary parse, `Variable` conversion, and `numeric_out_of_range` are all three true together. Tick them separately, but do not close the phase on a subset: any two without the third ships incoherent behaviour. A boundary parse with no reason code reports rejections whose `code` has no defined value; a reason code with no `Decimal` bound behind it names a condition nothing can detect; and `Variable` conversion without the boundary parse inherits the whole-body failure that the boundary parse exists to close.

---

## Phase 3 — Descriptors and the Index

The scaling mechanism. This is where the system stops evaluating every definition against every event.

- [x] **`descriptors` table** + many-to-many definition associations + inclusion in snapshot schema v2. Descriptor and association mutations bump `snapshot_version` exactly once transactionally; failed mutations leave metadata and version unchanged. Numeric selectors use canonical decimal strings validated at the TypeScript and Postgres boundaries and parsed exactly by the engine, including values beyond JavaScript's safe-integer range. The v2 migration bumps once to invalidate stale ETags. Descriptor deletion is `RESTRICT` in this phase.
- [x] **Definition-version extraction contract** — ordered label declarations and explicit timestamp source/path/encoding/failure policy. Label and timestamp source/path/encoding edits are breaking; policy-only timestamp edits are non-breaking.
- [x] **Descriptor resolution** — given an event, produce zero or more descriptors using exact typed conjunctive selectors and an inverted selector index rather than a descriptor scan.
- [x] **Descriptor → definitions index**, targeting O(1) lookup and O(k) in matching definitions.
- [x] **Dedupe by definition ID** across descriptors. Timestamp and parse-failure policy live on the definition, so dedupe never chooses between descriptor policies. See [Scheduling & Indexing](./plan.md#scheduling--indexing).
- [x] **Labels** — extract label paths, build the 128-bit `label_hash`, write the `Map`.
- [x] **Timestamp sourcing per definition** — wall clock or a definition-declared field; support epoch seconds, epoch millis, ISO 8601.
- [x] **Parse-failure strategy per definition** — fall back to wall clock, or reject that definition's output for the event.
- [x] **Benchmark:** descriptor resolution and index lookup separately and combined, scaled across definition counts (10 / 1k / 10k), with hit/miss, fixed-k, k-sweep, and multi-descriptor dedupe fixtures. Timings support the complexity claim; they do not prove it alone. Candidate evaluation is timed separately, and JSON deserialization remains isolated in `ingest/stage/parse`; hardware, fixture shape, commands, and reference results are recorded in `docs/testing.md`.
- [x] **Retain isolated JSON deserialization coverage** at `crates/bayou-bench/benches/ingest.rs` → `ingest/stage/parse`; do not duplicate it for Phase 3.
- [x] **Index-age instrumentation** — measure from the last successfully installed snapshot, not the last poll attempt; do not fail ingestion closed without a separately documented threshold decision.
- [x] **Exact 1,000-definition acceptance** — definitions span ten descriptors with known `k = 100`. The primary engine fixture resolves exactly one descriptor and asserts `evaluated == 100`, no non-candidate stats, and candidate-only rows. A separate overlap fixture resolves two descriptors while retaining the same candidate set and proves once-only evaluation for a definition reached through both descriptors.

**Done when:** with 1,000 definitions loaded, an event resolving exactly one descriptor evaluates only that descriptor's 100 definitions at the engine scheduling layer.

---

## Phase 4 — Authoring UI

First phase where a human can use the system without touching SQL.

> **Sequencing note:** the extraction preview needs sample events, but real sampling arrives in Phase 5. Build the preview against **pasted JSON** here, then switch its source to stored samples in Phase 5. Do not reorder to chase this — sampling depends on descriptors being stable, which they only become at the end of Phase 3.

- [x] **UI auth** for the frontend. Single tenant — no tenant scoping. See [Tenancy](./plan.md#tenancy).
- [x] **Descriptor CRUD** — list, create, edit, disable.
- [x] **Definition CRUD**, including filters, value type, labels, and granularity presets.
- [x] **Zen intellisense** wired into the editor — surface error sections inline as the user types, not at save. See [Authoring Experience](./plan.md#authoring-experience).
- [x] **Extraction preview against pasted JSON** — show extracted value, labels, filter result, timestamp resolution, and bucket.
- [x] **API key management** — generate, list, revoke.
- [x] **Definition lifecycle**: disable, soft-delete. Breaking edits mint a new metric version. See [Definition Lifecycle](./plan.md#definition-lifecycle).

### Phase 4 closure sequence

Do these in order. They close the acceptance gap without pulling Phase 6 chart/query behavior forward.

1. [x] **P4-A — Extract the reusable live-process fixture.** Move shared Postgres/ClickHouse setup and Node-hosted Next/engine spawning out of `apps/web/integration/postgres.live.ts`; allocate ephemeral ports and a collision-resistant per-run database name. Preserve the existing route-level `sumMerge(num_sum) == 49.5` assertion. **Boundary:** integration support only; no product behavior.
2. [x] **P4-B — Add narrow collection activity.** Add a server-only ClickHouse client and authenticated definition-activity route returning only `hasRows`, `rowCount`, and `latestBucket` for the current metric-version UUID. Validate/parameterize UUIDs, keep credentials server-side, and send `private, no-store`. Add route/query tests and a live arrival assertion. **Boundary:** `apps/web/lib/clickhouse/**` and the definition activity route; no sample reads or Phase 6 aggregates.
3. [x] **P4-C — Render arrival state and add one Chromium journey.** The definition card shows `Awaiting data` / `Data received` and polls only while visible. A role/label-driven browser test logs in; creates and edits a descriptor; proves inline malformed-Zen diagnostics; previews the shared pasted event; saves the enabled definition; generates and captures a one-time ingestion key; ingests the event; observes `Data received`; then exercises key revoke and definition/descriptor lifecycle confirmations. **Boundary:** control-plane components, Playwright config/spec, and browser-only helpers; no database fixture ownership.
4. [x] **P4-D — Wire reproducible execution.** Add the Node-hosted Chromium command, install Chromium in the integration CI job, upload trace/screenshots only on failure, rename the stale “Phase 2” CI step, and document commands/isolation in `docs/testing.md`. The CI command must use the extracted shared fixture and must not use fixed ports.

**Done when:** the checked-in Chromium journey authors the descriptor and definition entirely through rendered UI, ingests the shared `49.5` event with the generated key, and visibly observes `Data received`; the existing live SQL assertion still proves the aggregate value. Unit/model, route/live, and browser layers must all pass in CI before any Phase 4 checkbox closes.

**Acceptance status:** closed on CI. P4-A through P4-D are implemented. Local remediation evidence remains: the 11-test route/live suite passed, and the phase-isolated `BAYOU_ACCEPTANCE_PHASE=4 bun run test:browser` Chromium journey passed with pasted-JSON preview, `sumMerge(num_sum) == 49.5`, and browser-visible `Data received`; typecheck, lint, 53 web unit tests, and the production build also passed. Remote closure evidence: GitHub Actions run [30333204041](https://github.com/BayouDB/bayoudb/actions/runs/30333204041) completed successfully for implementation SHA `63d59451121fe0435ed88279fe2dd8f00fc9bb42`, with successful Rust, Web, and Integration jobs. Integration logs show `bun run test:acceptance` expanded to the live suite plus separate `BAYOU_ACCEPTANCE_PHASE=4` and `BAYOU_ACCEPTANCE_PHASE=5` Chromium commands; the live suite reported 11 passed and the Phase 4 browser run reported 1 passed.

---

## Phase 5 — Event Sampling

Phase 5 starts only after Phase 4 is closed. The operating decisions that previously blocked implementation are fixed in [Event Sampling](./plan.md#event-sampling): five-minute descriptor quota, one-minute unmatched quota, best-effort sample writes, 1 MiB payload eligibility, disable-without-purge, 24-hour post-expiry deletion objective, bounded reads, explicit sample capabilities, and additive snapshot-v2 rollout.

### Dependency-ordered implementation packages

Each package owns a disjoint production boundary. Later packages may consume earlier public contracts but must not reach across them with duplicate SQL, descriptor resolution, or auth logic.

1. [x] **P5-A — Metadata and snapshot production.** Add Postgres descriptor sampling fields (off/168h), singleton unmatched configuration (off/24h/stable UUID), inclusive 1–720h constraints, Drizzle commands, exactly-once transactional snapshot bumps, and additive v2 serialization. Failed validation/conflict leaves metadata and version unchanged; migration bumps the singleton version once. **Boundary:** Postgres migration plus `apps/web/lib/db/**` and TypeScript snapshot producer/tests.
2. [x] **P5-B — Engine snapshot consumption.** Parse optional sampling fields as disabled when absent, validate TTL/scope data, install sampling configuration atomically with the existing compiled snapshot, and preserve last-known-good on malformed data. **Boundary:** Rust snapshot types/sync tests only; no sampling writes.
3. [x] **P5-C — Sample storage contract.** Add the ClickHouse samples migration with `Enum8`, `DateTime64(3)`, `sample_id`, monthly partitioning, row TTL, and deterministic order; extend `bayou-testkit`; add a separate `SampleWriter` and exact raw-payload/scope/expiry round trips. Assert `SHOW CREATE TABLE` TTL metadata rather than sleeping for merges. **Boundary:** ClickHouse migration, `bayou-testkit` ClickHouse support, and `bayou-clickhouse` sample modules/tests.
4. [x] **P5-D — Hot-path sampling.** Retain original `RawValue` text beside `Variable`; refactor descriptor resolution once to provide candidates plus matched scopes; add concurrency-safe process-local descriptor and unmatched reservations with an injected clock; conditionally release failed reservations; prune stale scopes; skip rejected and >1 MiB events; compute expiry from the request snapshot; write samples best-effort without changing metric acknowledgements. Emit sample-written/failure/quota-skip/oversize telemetry and count every accepted unmatched event. Prove metric rows and `label_hash` are unchanged. **Boundary:** `bayou-engine` batch/rule/sampling/app/telemetry and their Rust tests; consume `SampleWriter`, do not alter its encoding.
5. [x] **P5-E — Server-side reads and authorization.** Add bounded cursor-based sample queries (20 default, 100 max, 2 MiB response), descriptor and unmatched routes, mutation routes for sampling settings, `private, no-store`, and explicit `descriptor_samples:read`, `unmatched_samples:read`, `sampling:write` checks. Verify scope existence and deny payloads to unauthorized principals. **Boundary:** Next.js ClickHouse sample query module, control routes, session capability mapping, and route/query tests; no UI.
6. [x] **P5-F — Sampling UI and real-sample preview.** Add descriptor opt-in/TTL controls, full-payload privacy disclosure, disable-without-purge and future-rows-only TTL copy, unmatched configuration/recent-sample panel, descriptor sample picker, and preview invalidation when draft/sample changes. Remove pasted JSON as the primary source after stored-sample acceptance exists. Do not display capped sample count as unmatched-event rate. **Boundary:** control-plane UI and authoring model/tests only.
7. [x] **P5-G — Reproducible acceptance and operations.** Extend the extracted full-stack fixture and Chromium journey: disabled ingest stores no sample; enabling sampling propagates through polling; a matching raw `49.5` payload is stored with exact scope/expiry; authorized UI selects it and previews value/label/timestamp; unauthorized routes cannot read it. Add deterministic concurrent quota/restart/failure tests, retain aggregate correctness, document the 24-hour TTL objective and monitoring query, and wire all targets into CI. **Boundary:** integration/browser fixtures, CI, and docs only; no new product behavior.

**Done when:** through the rendered UI, an administrator enables descriptor sampling, ingests a real event, selects the retained payload, and gets the deterministic `49.5` preview; disabled and unauthorized cases are proven, exact raw storage/expiry and metric correctness pass in the shared stack, and all Phase 5 telemetry is emitted. Fleet-wide unmatched-event rate remains an observability-backend task and is not approximated from capped samples.

**Implementation status:** P5-A through P5-G are implemented and accepted. The shared-stack route/live case proves disabled ingest retains no sample, waits for the engine to install the sampling mutation, stores the exact matching `49.5` payload with a 48-hour expiry, enforces descriptor and unmatched quotas, denies unauthenticated and capability-mismatched sample access, previews from the authorized stored payload, preserves `sumMerge(num_sum) == 49.5`, and reports collection activity. Deterministic Rust tests cover concurrent reservation, conditional product-path failure release, non-blocking producer acknowledgement while sample storage is blocked, rejected/oversize/multi-scope planning, stale-scope pruning, metric/`label_hash` invariance, and the documented one-sample restart burst. Disabled malformed TTLs preserve last-known-good. Sample reads use base64 with a strict fully serialized 2 MiB bound and explicit no-advance oversized-row results. The Chromium journey enables sampling, selects the retained payload, reproduces value/label preview, and visibly observes `Data received`. The 24-hour overdue-TTL health query and operating constraints are documented, and CI runs `bun run test:acceptance`, which executes the live suite once plus phase-isolated Phase 4 and Phase 5 Chromium modes with failure-only browser artifacts. Local remediation evidence remains: `cargo test --workspace --locked -- --include-ignored` passed, including all six migrated ClickHouse tables; all 83 engine unit tests and 11 snapshot-sync tests passed; TypeScript typecheck, ESLint, production build, and 53 web unit tests passed; the live integration suite passed (11); and both Phase 4 and Phase 5 Chromium modes passed (1 each). Remote closure evidence is GitHub Actions run [30333204041](https://github.com/BayouDB/bayoudb/actions/runs/30333204041) at implementation SHA `63d59451121fe0435ed88279fe2dd8f00fc9bb42`: Rust, Web, and Integration completed successfully, and Integration logs confirm the live suite (11 passed) plus separately executed Phase 4 and Phase 5 Chromium runs (1 passed each).

---

## Phase 6 — Query API and Grafana

- [x] **Benchmark first:** `mapFilter` projection + grouping-by-`Map` on a wide scan, against canonical hashing of the projection. The corrected 28.8M-row fixture settled the design question: direct Map grouping had a 2.419s 24h median versus 3.597s for canonical hash (hash/Map 1.474×), lower p95, CPU, and memory. Independent Rust/SQL canonical-hash checks, exact results, and identical scan accounting passed; keep direct Map grouping. This closed only after Phases 4 and 5 closed, preserving strict phase order. See [Phase 6 projected-label query benchmark](./docs/testing.md#phase-6-projected-label-query-benchmark).
- [ ] **Query API** covering all five [Required Query Shapes](./plan.md#required-query-shapes).
- [ ] **Partial-label rollup** via query-time map projection.
- [ ] **Bucket rollup** — finer stored granularity aggregated to coarser query granularity.
- [ ] **Label filters** — equals, not equals, not like — with data-skipping indices.
- [ ] **Multi-percentile reads** from a single sketch state.
- [ ] **Data-browsing UI** over the query API.
- [ ] **Materialized views for hot rollups** — only if the benchmark says the projection path is too slow.
- [ ] **Grafana plugin.**

**Done when:** all five query shapes are served through the API and charted in the UI.

---

## Phase 7 — AI-Assisted Recommendations

- [ ] **`suggestions` table** with `suggested → accepted | dismissed` status.
- [ ] **Provider-portable AI SDK** wired to OpenRouter.
- [ ] **Async job runner** — descriptor creation, periodic, and shape-drift triggers.
- [ ] **Shape-drift detection** — hash the set of JSON paths seen in samples; re-run when new paths appear.
- [ ] **Descriptor suggestions** from unmatched samples (the cold-start case).
- [ ] **Definition suggestions** from a descriptor's samples.
- [ ] **Path validation** — discard any proposed path that doesn't resolve in a real stored sample, before it is ever shown.
- [ ] **Suggestions open as drafts** in the authoring UI, never auto-applied.
- [ ] **Dismissals persist** and are never re-proposed.
- [ ] **Privacy disclosure** — payloads reach a third party. Revisit whether this needs its own opt-in.

**Done when:** a fresh deployment with unmatched traffic proposes a usable descriptor without the user writing anything.

---

## Cross-Cutting — Ongoing

Not a phase. These run alongside everything.

### Observability

- [x] **OTel scaffolding** — start in Phase 1, minimally. A `tracing` seam in `bayou-engine/src/telemetry.rs` using `tracing-opentelemetry`'s `MetricsLayer` field naming, off by default; adding the layer turns the call sites into real instruments untouched.
- [x] Events received / accepted / rejected. Rejections counted by reason code; whole-request rejections counted separately.
- [x] Definitions evaluated per event; filter pass/skip ratio.
- [x] Extraction failures by definition — signals a rule gone stale against changing payloads.
- [x] ClickHouse write latency and `async_insert` batch behavior.
- [x] **Index age** — measured from the last successfully installed snapshot; the staleness ceiling remains a separate policy decision.
- [x] Sample write rate and unmatched-event rate. The Phase 5 tracing/OTel seam emits written, failure, quota-skip, oversize-skip, and every accepted unmatched event.
- [ ] Evaluate ClickStack as the backend.
- [ ] **Dogfood:** ingest BayouDB's own OTel output as events and define metrics over it.

### Performance

Per [Performance & Benchmarking](./plan.md#performance--benchmarking), benchmarks are for catching regressions *and* testing assumptions. Every phase above ships its own; additionally:

- [ ] **Benchmarks run in CI** with regression thresholds, once the baseline is meaningful.
- [ ] **End-to-end ingest→ack measurement.** The Phase 1 baseline stops before the ClickHouse write, so nothing measures the full `POST`→acknowledgement path today. Wanted as an operational number, **not** as a CI regression gate — for the same reason the baseline excludes it: flush variance would dominate. Feeds the ingest→queryable lag target below.
- [ ] **Set rough targets** — events/sec/node, definitions evaluated/sec, ingest→queryable lag. Currently unset, which makes "as fast as possible" untestable. Phase 1's baseline now gives something to set them against: in-process parse+extract at ~1.7 µs/event (parse 1.72 µs vs extract 0.082 µs over 1,000 events, Apple M1), ~560 Kelem/s flat to batch size 1,000. The numbers exist; the targets still do not.

### Hazards knowingly shipped

Call these out in the README so they aren't discovered in production:

- [x] **Cardinality is unenforced.** A label bound to `user_id` will hurt ClickHouse badly.
- [x] **Duplicates inflate `SUM`/`COUNT`/`AVG`** — at-least-once plus client retries.
- [x] **Late arrival is unbounded** — events may write into arbitrarily old buckets.

---

## Decisions Still Needed

Each is forced by the phase listed. Deciding earlier is fine; later is not.

| Decision | Forced by | Notes |
| --- | --- | --- |
| ~~**Event Model sign-off**~~ | Phase 1 | **Resolved** — signed off by shipping it. One object or an array of objects, per-element rejection by index with stable codes. `crates/bayou-engine/src/{batch,report}.rs`; plan.md [Event Model](./plan.md#event-model) and [Partial Failure](./plan.md#partial-failure), which now record the Phase 1 limitation rather than the intent. |
| ~~Batch size cap~~ | Phase 1 | **Resolved** — 10,000 elements per request, `batch_too_large` at `413`. `bayou_engine::batch::MAX_EVENTS_PER_REQUEST`, sized against the 16 MiB body limit (`MAX_BODY_BYTES`) and the 64-request concurrency cap. |
| ~~Percentile sketch — `quantilesDD` vs `quantilesTDigest`~~ | Phase 1 | **Resolved** — `quantilesDD` at relative accuracy `0.01`, for the uniform relative error bound. Reasoning and the writer-discipline hazard: `migrations/clickhouse/0001_create_metrics.sql` and `migrations/clickhouse/README.md` § Percentiles. The accuracy constant is guarded by `bayou_clickhouse::QuantileAccuracy`. |
| ~~ClickHouse partitioning key and retention~~ | Phase 1 | **Resolved (key)** — `PARTITION BY toYYYYMM(bucket_ts)`; monthly bounds the partition count under unbounded late arrival and keeps a time-spanning batch from shattering into many write groups. `migrations/clickhouse/0001_create_metrics.sql`. Retention is still unset — no TTL on `metrics`. |
| ~~Invalid-input accounting~~ | Phase 1 | **Resolved** — whole-body failures count on `bayou.ingest.requests.rejected` by code; rejected elements count on `bayou.ingest.events.rejected` by code, with `received = accepted + rejected` as an asserted invariant. Clean batches emit no rejection series at all. `crates/bayou-engine/src/telemetry.rs`. |
| ~~Postgres table layout and metric-definition versioning/history~~ | Phase 2 | **Resolved** — a stable logical definition UUID owns positive integer versions; each version has an independent UUID used as ClickHouse `metric_id`. Non-breaking edits retain the current version identity; data-incompatible edits mint one. ClickHouse `metric_id` is consequently `UUID`, not `String`. |
| ~~Descriptor format and registration~~ | Phase 3 | **Resolved** — stable UUID; non-empty ordered conjunction of exact tagged scalar selectors on static paths; many-to-many stable definition associations; no unassigned evaluate-all fallback; descriptor deletion restricted in Phase 3. |
| Index staleness ceiling | Phase 3 | Needs the index-age metric first. |
| ~~Granularity refinement behavior~~ | Phase 4 | **Resolved** — refinement is breaking and mints a metric version; coarsening retains identity. |
| ~~Descriptor deletion cascade~~ | Phase 4 | **Resolved** — deletion remains blocked; Phase 4 exposes associations and reassignment/disable guidance, not `DELETE`. |
| ~~Disabling sampling — purge or just stop?~~ | Phase 5 | **Resolved** — disabling stops future writes; retained rows keep their original expiry. UI disclosure is mandatory; Phase 5 has no purge operation. |
| ~~Sampling quotas and write-failure semantics~~ | Phase 5 | **Resolved** — one descriptor sample/5m/replica and one unmatched sample/minute/replica; sample writes are best-effort, never alter metric acknowledgements, and failed reservations are conditionally released. |
| ~~Sample retention and read bounds~~ | Phase 5 | **Resolved** — 1 MiB sample eligibility, 20/default and 100/max reads, 2 MiB encoded response, and an operational objective of deletion within 24h after `expires_at`; CI does not wait for TTL merges. |
| ~~Sample authorization and unmatched-rate source~~ | Phase 5 | **Resolved** — explicit sample read/write capabilities. Emit the true unmatched counter through OTel; do not show capped sample count as a rate. Fleet-wide UI rate waits for a telemetry backend/query contract. |
| ~~Label layout cost~~ | Phase 6 | **Resolved and phase-closed** — after Phases 4 and 5 closed, the corrected canonical-hash run selected direct projected-Map grouping (1.474× faster by paired 24h median, lower p95/CPU/memory, exact results and identical scans). |
| AI prompt/context strategy | Phase 7 | Samples per request, truncation of large payloads. |
| AI privacy opt-in | Phase 7 | Payloads leave the system boundary. |

Resolved rows stay in the table — what was settled, and when, is part of what it is for. plan.md now carries each of these decisions in the section that owns it, so the `<!-- Open: … -->` markers for the batch size cap, the partitioning key, the body limit, and the percentile sketch are cleared. Retention is the one half still genuinely open, and its marker was narrowed to say only that.

## Decision Log

Record decisions made *during* execution that changed or added to plan.md. Newest first.

<!-- - YYYY-MM-DD — What was decided, why, and which plan.md section was updated. -->

- 2026-07-30 — **Review remediation tightened sampling acknowledgement, sample pagination, and UI login security.** Sample writes now transfer to a bounded background worker so producer acknowledgement cannot be delayed after metric commit; authorized sample responses use base64 and a fully serialized 2 MiB bound without cursor omission; deployment-wide Postgres state applies progressive administrator lockout across web replicas. Updated plan.md — [Frontend / API](./plan.md#frontend--api-nextjs) and [Event Sampling](./plan.md#event-sampling).
- 2026-07-30 — **The Phase 4 Zen gate is closed with the pinned native Node adapter.** `@gorules/zen-engine@0.55.0-beta.6` exposes standalone evaluation and structured parser failures. BayouDB uses evaluation against an empty object only to force parsing/compilation, explicitly ignores the expected missing-data `vmError`, normalizes real parser/compiler failures to inline ranges, and proves selected semantics against shared Rust fixtures. Preview rejects unsafe numeric JSON text before JavaScript can round it. Updated plan.md — [Metric Definitions](./plan.md#metric-definitions).
- 2026-07-30 — **Zen TypeScript remains a hard gate for public definition writes.** The registry's stable package is 0.54 while the Rust engine is 0.55.1; the 0.55 beta exposes evaluation but no standalone compile/intellisense API, and JavaScript input rounds unsafe integers before evaluation. Aggregate definition commands were built with an injected pre-transaction validator, but create/edit routes and preview remain deliberately unexposed until cross-runtime fixtures pass. Updated plan.md — [Metric Definitions](./plan.md#metric-definitions).
- 2026-07-30 — **Phase 4 control-plane lifecycle contracts are fixed before implementation.** Granularity refinement mints identity while coarsening retains it; descriptor deletion remains blocked; definition-plus-association saves are atomic; enabled definitions require an active descriptor except visibly unscheduled legacy rows; definition deletion is soft with no Phase 4 restore; key revocation is idempotent and revoked safe metadata remains visible; preview includes timestamp/bucket diagnostics. UI auth uses a deployment-provisioned administrator credential, signed expiring cookie sessions, capability-bearing principals, same-origin mutation checks, and strict separation from engine bearer auth. Updated plan.md — [Frontend / API](./plan.md#frontend--api-nextjs), [Ingestion Auth](./plan.md#ingestion-auth), [Definition Lifecycle](./plan.md#definition-lifecycle), and [Data Descriptors](./plan.md#data-descriptors).
- 2026-07-29 — **Phase 3 descriptor, label, timestamp, and snapshot v2 contracts are fixed before implementation.** Descriptors use exact typed conjunctive selectors and many-to-many stable definition associations with no implicit fallback; labels are ordered static paths with per-definition rejection and unchanged canonical hashing; timestamps have explicit source/encoding/policy and identity-bearing changes mint a metric version; schema v2 rolls out engine-first and its migration bumps the global version once. Updated plan.md — [Data Descriptors](./plan.md#data-descriptors), [Granularity & Timestamps](./plan.md#granularity--timestamps), [Definition Lifecycle](./plan.md#definition-lifecycle), and [Definition Sync](./plan.md#definition-sync).
- 2026-07-28 — **Plain HTTP ingestion is loopback-only unless a deployment explicitly asserts trusted TLS termination.** The engine does not terminate TLS, so a non-loopback bind now requires `BAYOU_TRUSTED_TLS_PROXY=true`; direct exposure would send long-lived producer keys over plaintext. Snapshot polling also disables redirects, applies finite time/size bounds, and installs versions monotonically. Updated plan.md — [Engine / Core](./plan.md#engine--core) and [Definition Sync](./plan.md#definition-sync).
- 2026-07-28 — **Breaking definition identity is enforced at both application and database boundaries.** Constrained operations separate non-breaking edits from version-minting edits, while a Postgres trigger rejects in-place changes to `value_expression` or `value_type`. This prevents future callers or direct SQL from silently mixing incompatible values under one ClickHouse UUID. Updated plan.md — [Database — Metadata Store](./plan.md#database--metadata-store).
- 2026-07-28 — **Path-aware deserialization is closed for the current unrestricted Zen model.** Dynamic keys, whole-object operations, and comprehensions mean BayouDB cannot infer a sound complete path set; speculative pruning would change rule semantics. Revisit only with compiler-authoritative dependencies or a deliberately restricted rule language. Updated plan.md — [Engine / Core](./plan.md#engine--core).
- 2026-07-28 — **Phase 6 label-layout cost is measured with canonical projected-label hashing: group by the projected Map directly.** On the corrected 28.8M-row fixture, canonical hashing was 1.474× slower by paired 24h median, used more CPU and memory, worsened p95, and introduced collision semantics without avoiding projection. Independent Rust/SQL hash checks, exact results, and identical scans passed. Neither path needs a materialized view under the experimental envelope. Phase 6 remains unchecked pending strict Phase 4/5 closure. Updated plan.md — [Static Schema](./plan.md#static-schema-not-per-metric-ddl) and [Open Questions](./plan.md#open-questions).
- 2026-07-27 — **Phase 4 closure and the Phase 5 sampling operating contract are fixed before more code.** Phase 4 gets only a narrow current-metric activity badge plus one checked-in Chromium journey, not an early query API. Phase 5 uses additive snapshot v2 fields, exact `RawValue` payloads up to 1 MiB, five-minute descriptor and one-minute unmatched per-replica quotas, best-effort independent sample writes, disable-without-purge, bounded reads, explicit capabilities, and a measured 24-hour post-expiry deletion objective. The true unmatched counter is emitted through OTel; a fleet-wide UI rate waits for a telemetry backend rather than misrepresenting capped sample count. Updated plan.md — [Authoring Experience](./plan.md#authoring-experience), [Event Sampling](./plan.md#event-sampling), and [Observability](./plan.md#observability).
- 2026-07-27 — **Ingestion keys use a versioned high-entropy format and fast digest validation.** Keys are `byu_` plus 32 random bytes in unpadded base64url; Postgres and engine snapshots carry only lowercase SHA-256 digests, while the plaintext is returned once and a short prefix supports display. A password KDF is deliberately not used for uniformly random 256-bit machine credentials on the ingest hot path. Engines compare fixed-size digests in constant time. Updated plan.md — [Ingestion Auth](./plan.md#ingestion-auth).
- 2026-07-27 — **Definitions have separate logical and data-version UUIDs; ClickHouse `metric_id` is the latter and is now `UUID`.** A logical definition keeps its UUID across edits. Non-breaking edits retain the current version UUID; data-incompatible edits mint the next positive integer version with a fresh UUID. This avoids a composite analytical sort key while preserving coherent historical series. Updated plan.md — [Database — Metadata Store](./plan.md#database--metadata-store) and [Definition Lifecycle](./plan.md#definition-lifecycle).
- 2026-07-26 — **The `RawValue` boundary parse is deferred to Phase 2 and is an acceptance criterion there, not a footnote.** `serde_json::Value` rejects numbers beyond `f64` at parse time, so one `1e400` fails the whole request — verified live at one bad number among 10,000 events rejecting all 10,000. This satisfies the letter of § Partial Failure (parsing failed, so the body is rejected) while defeating its rationale. The deferral is correct rather than convenient: `numeric_out_of_range` is scoped to Phase 2 alongside `Variable` conversion, so fixing it in Phase 1 would have shipped either the behaviour with no reason code to name it or the code with no `Decimal` bound behind it. Phase 2 parses the array shell into per-element `RawValue` slices, which is what finally satisfies the per-element contract for numeric failures. Updated plan.md — [Partial Failure](./plan.md#partial-failure) now records the current limitation rather than describing behaviour the code lacks.
- 2026-07-26 — **Narrowing the client-visible write error is deferred to Phase 2, tied to the ingestion-auth task.** The per-group `error` field currently carries the ClickHouse error verbatim, including host, port, database, table and column list; no credentials leak, since basic auth is header-borne, and the full message is already logged operator-side. Acceptable for Phase 1 because the loopback default has no auth boundary and therefore no untrusted audience — the deferral is scoped to that condition rather than left open-ended, since the audience changes the moment API keys exist. Phase 2 reduces the field to `error_kind` plus `retryable`. No plan.md change: this is an implementation criterion, not a design decision.
- 2026-07-26 — **`207 Multi-Status` reports per-group outcomes; it does not promise fault isolation between groups.** Measured against a live server, ClickHouse merges concurrent async inserts into one server-side flush block nondeterministically, so a per-entry fault isolates to its group but a flush-time fault fails every group that shared the block, and which groups those are varies run to run. No client-side lever exists — async-insert queue keys normalize away SQL comments and `log_comment`. The delivery contract is unchanged and the per-group atomicity claim still holds; what the response must not be read as promising is independence. Correlated failure is acceptable, inaccurate reporting is not. Updated plan.md — [Delivery Semantics](./plan.md#delivery-semantics) and [Partial Failure](./plan.md#partial-failure).
- 2026-07-26 — **Events carrying a number outside `Decimal`'s range are rejected as individual array elements, with the reason code `numeric_out_of_range`.** Zen's `Variable::Number` is a `rust_decimal::Decimal` (max ~7.9 × 10²⁸) and a larger JSON number fails deserialization of the whole event; BayouDB ingests arbitrary user JSON, so this is reachable in normal operation. One code covers both directions — a magnitude too small to represent is as out of range as one too large, and splitting them gives a producer nothing more to act on. This extends the signed-off partial-failure semantics rather than changing them — reported by index, counted as a rejected event, batch otherwise written. It follows that conversion is **per element**: deserializing a batch as one `Vec<Variable>` would fail the whole body on a single bad number, so plan.md states that as a constraint. The path arrives in Phase 2 with `Variable` conversion, not in Phase 1. Ruled alongside it: extraction reads typed values out of `Variable` directly and never serde-serializes it, because default features render `42.5` as `42`; `arbitrary_precision` is enabled as defense in depth, not as the mechanism. Updated plan.md — [Partial Failure](./plan.md#partial-failure) and [Metric Definitions](./plan.md#metric-definitions).
- 2026-07-26 — **The hot path uses `zen-expression`, not `zen-engine`.** Decision-graph `evaluate` is async and its future is `!Send` (`Rc`-based `Variable`s held across awaits, plus an `Rc<RefCell<…>>` QuickJS module loader), so axum handlers cannot await it without a `LocalSet` or an equivalent workaround; it also measured ~65× more expensive per event and pulls in QuickJS, `reqwest`, `jsonschema` and cloud-signing crates. `zen-expression` is synchronous and its compiled `Expression` is `Send + Sync` (verified under 8 threads × 10k concurrent evaluations on one shared `Arc`). Updated plan.md — [Metric Definitions](./plan.md#metric-definitions) and [Engine / Core](./plan.md#engine--core).
- 2026-07-26 — **No JSON parser swap; deserialize directly into `Variable` instead.** Measured on a 1.5 KB nested event, `sonic-rs` (+0.2%) and `simd-json` (−1.4%) are indistinguishable from `serde_json` once the target is `Variable`, because ~50% of the cost is parser-independent `Variable` construction and serde's visitor API defeats SIMD parsers. Going through `serde_json::Value` first measured 11.9% slower, making the direct path the available win. This replaces the plan's `sonic-rs`/`simd-json` upgrade path outright; the remaining headroom is a path-aware `DeserializeSeed`, filed as Phase 2 research. Updated plan.md — [Engine / Core](./plan.md#engine--core) and [Performance & Benchmarking](./plan.md#performance--benchmarking).
