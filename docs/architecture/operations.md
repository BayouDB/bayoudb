# Operations and known risks

## Performance & Benchmarking

Performance is a **primary requirement**, not a phase that comes after correctness. The aspiration is to consume, process, and write events as fast and as efficiently as the hardware permits — line speed as the deliberately unreachable target.

Which means the hot path needs **benchmark harnesses from the start**, not eventually:

- Descriptor resolution and index lookup, including the schedule/index work used by extraction benchmarks.
- Zen evaluation, comparing AOT-compiled against interpreted to confirm the compilation step actually pays. The ceiling is low — evaluation measured ~95 ns against ~14.8 µs of deserialization, well under 1% of per-event cost — so this harness is for guarding the property, not for finding time.
- JSON deserialization into `Variable` — **measured** as the single largest per-event cost by a wide margin (~14.8 µs on a 1.5 KB nested event, >99% of the total), and roughly half of that is `Variable` construction rather than parsing. See [Engine / Core](engine.md#engine--core) for why the remedy is not a faster parser.
- Row construction and the ClickHouse write path remain separate from the deterministic parse/schedule/extract gates.

The indexed benchmark names are explicit: `ingest/parse_schedule_extract` includes descriptor resolution and index lookup, while `ingest/array_schedule_extract/1024` measures one parsed event producing exactly 1,024 rows. Neither benchmark includes writer/network work.


Two things the harnesses are for, in order of importance:

1. **Catching regressions.** A refactor that quietly halves throughput should fail something, not get discovered in production six weeks later.
2. **Testing assumptions.** This plan asserts that descriptor indexing avoids meaningful work, that AOT compilation is worth its complexity, and that sparse ClickHouse columns are ~free. Each is plausible and none is measured — AOT compilation is confirmed to exist and to be lock-free shareable, but not yet measured against interpreting the same rule. Benchmarks are how they stop being assumptions.

**Initial performance targets (2026-07-28).** These are workload-specific evaluation targets, not universal SLOs. On an Apple M1 MacBook Air (8 cores/16 GB), Docker Desktop with the pinned single-node ClickHouse, a ~35-byte numeric event, batches of 100, concurrency 4, one matching definition, and acknowledged `async_insert`: sustain **at least 1,500 events/s/node**, evaluate **at least 1,000,000 compiled definitions/s/core** in the isolated AOT fixture, and keep **POST start → acknowledged/queryable p95 below 500 ms**. Ack already guarantees queryability; the operational harness additionally reports request start → completion of a confirming `SELECT`, but does not gate it. Reference evidence measured 1,832 events/s, 229 ms POST→ack p50 / 243 ms p95 / 243 ms p99, and 206 ms request-start→confirming-SELECT for a separate probe, with zero failures. Shared CI gates only deterministic in-process parse/extract and AOT properties with broad thresholds; live ingest-to-ack remains an operator-run measurement because ClickHouse flush and runner scheduling noise dominate it. Revisit these rough targets with production payloads, candidate count `k`, and hardware before making capacity promises.

## Observability

BayouDB has to be observable itself, not just a tool for observing other things.

**OpenTelemetry** for emission — vendor-neutral, and the obvious default given the domain. The engine installs a real `tracing-opentelemetry` metrics layer and OTLP/HTTP exporter only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; its default remains inert.

**ClickStack was evaluated and rejected as BayouDB's default backend** at pinned HyperDX/ClickStack release `@hyperdx/app@2.32.0`. It supports OTel metrics/logs/traces and is MIT-licensed, but its deployment owns MongoDB, an app, a collector, and a separate ClickHouse 26.5 while BayouDB pins 26.3. Sharing its schema-creating collector with BayouDB's application database would couple independent migrations; operating a second stateful stack is not justified for the engine's 26 bounded instruments. The accepted smaller backend is the pinned upstream collector's ClickHouse exporter writing a separate seven-day `otel` database on the existing server. Full evidence, reproducible input hashes, TLS/auth constraints, and the dogfood runbook are in `docs/observability.md`.

Dogfooding fans the same OTLP metric stream into a bounded OTLP/JSON adapter and authenticated `/ingest`. The adapter forwards only numeric `bayou.*` points and an explicit low-cardinality attribute allow-list. Its internal request marker suppresses telemetry only when the authenticated key digest matches the dedicated `BAYOU_DOGFOOD_INGEST_KEY_SHA256`; an ordinary producer cannot blind telemetry by copying the marker header. The default OTLP host port binds to loopback; remote ingress requires a separately authenticated/TLS deployment boundary.

What needs instrumenting, at minimum:

- Events received, accepted, rejected.
- Definitions evaluated per event; filter pass/skip ratio.
- Extraction outcomes by definition, including event/source misses, item value misses, item-local failures, array items examined, empty arrays, and rows emitted. Zen returns `Ok(Null)` for a JSON path that does not resolve rather than an error, so a misspelled path and a legitimately absent field are indistinguishable at the call site — nothing distinguishes them per event. Count a `Null` extraction as a miss and expose the rate per definition; a rule that starts missing on nearly every event is as close to "this rule is broken" as the engine can get.
- Rows written to ClickHouse; write latency; and client write-group submission behavior: attempted/committed/failed groups, attempted/committed rows, partition fan-out, encoded request/group bytes, and failures classified by stable error kind and retryability. These are client-side groups submitted with `async_insert`; actual server flush coalescing remains ClickHouse-controlled and is inspected through `system.asynchronous_insert_log`.

- **Index age** — how long since the last successful definition fetch. This is what the open staleness-ceiling question depends on; you cannot alarm on stale definitions without measuring it.
- Sample write rate, failures, quota/oversize skips, and unmatched-event rate. The unmatched counter covers every accepted zero-descriptor event, not only retained samples. It doubles as a product signal, but a fleet-wide UI rate requires a selected telemetry backend and query contract; capped ClickHouse sample counts must never be presented as that rate.
- Sample TTL health: rows remaining more than 24 hours after `expires_at`, with an alert against the Phase 5 operational objective.

There is a pleasant symmetry available here: BayouDB emitting OTel means BayouDB can ingest its own telemetry as events and define metrics over them. Good dogfooding, and a genuinely useful early test case.

## Version Control

This project uses **GitButler** (`but`) for its version-control workflow — branching, committing, diffing, and history edits.

- Multiple agents may work in this repository concurrently. Do not modify another agent's work — no amending, squashing, discarding, or force-pushing their commits.
- Each agent session gets a dedicated branch; commit only what belongs to that session.
- **Integration is direct-to-main by default.** After verification, land the branch with GitButler (`but land`) instead of opening a pull request. Create a PR only when the user explicitly requests one.
- Unrelated changes in one file get split by hunk rather than committed together. Tests travel with the behavior they verify.
- Small follow-up fixes get amended into the unpublished commit they belong with, rather than accumulating fixup commits.
- Commit messages state what changed, why, and any decision worth recording.

## Data Flow

<!-- Step-by-step path of an event from ingestion to queryable metric -->

0. Engine has fetched metric definitions and descriptors from the frontend API and built its in-memory index.
1. Event arrives directly at the Rust core (`POST` today, Kafka later) — bypassing the frontend API.
2. Engine resolves descriptors from the payload once; that result supplies both definition candidates and sampling scopes.
3. Index lookup yields candidate metric definitions; the same definition may be reached through several descriptors.
4. Candidate definitions are deduped by ID. Each definition arrives carrying one already-resolved timestamp and parse-failure policy — the control plane applied its override or its descriptors' common default before serializing — so no behavior-bearing descriptor context is discarded.
5. Filters are evaluated once against the original event; a false filter skips the definition.
6. The declared row source yields zero or more rows. In array mode, shared event labels and one timestamp/bucket are resolved once, then values and item labels are evaluated in source order with per-item partial failure.
7. Metric rows are split into single-partition, single-block write groups and written via acknowledged `async_insert`; the response distinguishes committed and retryable write groups. Array fan-out is capped at 1,024 items per definition/event and 100,000 extracted rows per request.
8. Independently eligible samples reserve their process-local quota and best-effort write the original raw element; sample outcomes never rewrite the metric acknowledgement.
9. Aggregates and authorized samples are queried through separate frontend server APIs; Grafana consumes only the aggregate query surface.
### Test-event operational boundary

The control panel and hosted MCP share one server-only validation-event application service. The cookie-authenticated control route requires `validation:write`; MCP exposes exact scope `validation:write` through `publish_validation_event` and calls the service directly rather than the browser route. Both inputs are keyless and accept one JSON object of at most 256 KiB.

The service validates optional descriptor and current metric targets in Postgres, then calls `POST /ingest/validation` with a distinct deployment credential sent control-plane → engine. It performs one authenticated `[]` readiness preflight, followed by at most one real send only when the required snapshot is loaded. Both requests disable redirects and caches and share a ten-second deadline. The event is never retried automatically, especially after a write may have committed; only an explicit new action may send it again.

The service never exposes or persists the validation credential and never logs, caches, echoes, or URL-encodes the credential or event. The engine's shared handler may still write matching metric rows and enabled retained samples. The credential is distinct from the engine → control-plane snapshot credential and from producer keys. Missing configuration is `503`; unauthorized validation upstream, deadline, network, and malformed responses are sanitized as gateway failures; valid reports and not-ready envelopes are `200`.

No producer behavior changes. Public `POST /ingest` remains exclusively authenticated by snapshot-distributed `byu_` keys, with no validation-credential fallback and no ordinary-path allocation or serialization cost for diagnostics. Full-stack acceptance proves the keyless validation boundary separately from named producer-key create/revoke and direct public-ingest coverage.


## Open Questions

Decisions made have moved into the sections they belong to; deliberate deferrals are in [Non-Goals](overview.md#non-goals). What remains genuinely open:

- **Index staleness ceiling** — is there a point where the engine should alarm rather than quietly run on an old index? Depends on the index-age metric, which is already emitted (see [Observability](operations.md#observability)); the policy is what is undecided.

### Knowingly shipping without

Tracked here rather than in Non-Goals because these are hazards rather than scope cuts, and should be called out in the repo:

- **Cardinality enforcement.** A label bound to `user_id` will hurt ClickHouse badly. Being unopinionated about incoming data makes this likely rather than hypothetical. We write anyway for now.
- **Duplicate-driven inflation.** At-least-once plus client retries means `SUM`/`COUNT`/`AVG` can overcount during an outage recovery.
- **Unbounded late arrival.** Events may write into arbitrarily old buckets.

