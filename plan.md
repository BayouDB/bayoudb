# BayouDB

A multi-module database system for ingesting raw JSON events and extracting user-defined metrics from them.

> **This document holds design and rationale.** For the phased task breakdown and progress tracking, see [EXECUTION.md](./EXECUTION.md).

## Overview

Most metrics systems make you decide what to measure at instrumentation time. A producer calls `counter.increment("login.success", {platform: "pc"})` and that choice is baked into deployed code. When someone later asks for p99 login duration broken out by region, the answer is: change the producer, redeploy, wait. The data needed to compute it was never sent.

BayouDB moves that decision out of the producer. Producers send whole events as raw JSON — no schema, no required fields, no negotiation:

```json
{ "eventName": "login", "appName": "web", "duration_ms": 42, "platform": "pc", "region": "us" }
```

Extraction is configured separately, against traffic already flowing: *"when `eventName` is `login`, extract `$.duration_ms` as a numeric value, labeled by `$.platform` and `$.region`, bucketed at 30 seconds."* That definition goes live within seconds and can be edited or removed without touching a producer. This suits teams whose event streams are polyglot, or whose producers they do not control — the cost of being wrong about what to measure drops to editing a rule.

The workflow:

1. **Send events.** Point producers at the ingest endpoint.
2. **Define descriptors** — which fields identify a kind of event (`eventName` + `appName`). These make extraction selective, so a rule is only evaluated against events it could plausibly match.
3. **Define metrics** — value, labels, filter, granularity. Authored in a UI with live rule validation and a preview run against real sampled traffic, so you see what a rule extracts before saving it.
4. **Query** the resulting aggregations through the API, the UI, or Grafana.

Mechanically: a stateless Rust engine receives events, resolves descriptors, evaluates rules with [Zen](https://github.com/gorules/zen), and writes pre-bucketed rows into ClickHouse, which does the aggregation. A Next.js app owns authoring, metadata, and the query surface. See [Architecture](#architecture).

**One honest limit.** "Decide later" means later than *instrumentation*, not later than *ingest*. Extraction happens as events arrive and raw payloads are not retained, so a new definition produces data from the moment it is created — there is no backfill over history. [Sampling](#event-sampling) keeps a small window of raw payloads, but for authoring and preview, not replay.

## Goals / Non-Goals

### Goals

- **Unopinionated about incoming data.** Rather than imposing a schema or strong requirements on producers, data arrives raw (JSON for now) and injectable rules drive runtime extraction of the specific pieces we care about.
- **Horizontally scalable core.** The engine scales by adding containers/nodes. Multiple ways to get data in: `POST` requests to start, Kafka consumption later.
- **Metrics as dynamic extraction.** A metric's job is to pull a value out of an incoming JSON event, plus any labels (e.g. `platform`, `region`), and push it downstream to ClickHouse so its AggregatingMergeTree can serve dynamic aggregations.
- **Polyglot data in, queryable aggregations out.** You instruct the system what to extract and over what granularity; the resulting aggregations are queryable through the frontend API, with additional layers on top (e.g. a Grafana plugin).
- **Tens to thousands of live metric definitions.** Supported via highly efficient in-memory indexes (see [Data Descriptors](#data-descriptors) and [Scheduling & Indexing](#scheduling--indexing)).
- **Performance is a first-class priority, not a later optimization.** Consume, process, and write events as fast and as efficiently as the hardware allows — line speed as the deliberately unreachable target. See [Performance & Benchmarking](#performance--benchmarking).

### Non-Goals

Explicitly out of scope for now. Each is a deliberate deferral, not an oversight.

- **Kafka consumption.** Designed for, not built yet. `POST` is the only ingestion path in v1.
- **Exactly-once delivery.** At-least-once is accepted; see [Delivery Semantics](#delivery-semantics).
- **Bounded late arrival.** Events may land for arbitrarily old buckets, unbounded.
- **Cardinality enforcement.** A known hazard we knowingly ship without — see [Knowingly shipping without](#knowingly-shipping-without).
- **Automatic or implicit AI disclosure.** Phase 7 recommendations require a separate, explicit AI opt-in; sampling consent alone never authorizes third-party processing.
- **Multi-tenancy.** Single tenant for v1, with `tenant_id` reserved in the ClickHouse sort key so it stays retrofittable — see [Tenancy](#tenancy).

## Architecture

<!-- High-level diagram or description of how the components fit together -->

Two planes, split by responsibility, each backed by its own store:

- **Control plane — Frontend / API (Next.js) → Postgres.** Metadata and UI. Users browse data and author metric definitions and descriptors here; Postgres is the system of record for them.
- **Data plane — Engine / Core (Rust) → ClickHouse.** Events are ingested *directly* by the Rust component, not routed through the frontend API. The core pulls definitions and descriptors *from* the frontend API and writes extracted metrics to ClickHouse.

The two stores are deliberately separate: Postgres holds a small, transactional, frequently-read-but-rarely-written config set, while ClickHouse holds the high-volume append-only metric stream. Nothing in the hot path touches Postgres directly — the engine reads definitions through the frontend API and caches them in memory.

Core property to preserve: **the Rust core engine and runtime are effectively stateless.** Values are extracted with Zen and written directly to ClickHouse, which is the stateful aggregation system.

## Tenancy

**Single tenant for v1 — with one column reserved.**

No tenant filtering anywhere: no `tenant_id` in Postgres, no tenant scoping in UI auth, no key→tenant mapping in the engine. A deployment serves one group of people, and everyone who logs in sees every descriptor, metric, and sample.

The one exception is the ClickHouse sort key, which reserves `tenant_id` in the **leading position** from day one, holding a constant value:

```sql
ORDER BY (tenant_id, metric_id, bucket_ts, label_hash)
--        ^^^^^^^^^ constant in v1
```

Why this one thing and nothing else: virtually every part of multi-tenancy is cheap to retrofit. A `tenant_id` column in Postgres is a migration and a backfill. UI filtering is application code. Descriptor identity is a schema change on a small table. But ClickHouse permits *appending* to a sort key only under narrow conditions and **never prepending** — and `tenant_id` has to be a prefix to be useful, so one tenant's queries scan only their own data. Adding it later means building a new table and re-inserting all history through it, which on the high-volume metrics table is the most expensive migration in the system.

A constant column compresses to nearly nothing and a constant sort-key prefix does no discriminating work at query time, so the reservation costs approximately zero. It buys back the only door that is genuinely expensive to reopen.

If multi-tenancy ever arrives, these are the places it reaches: descriptor identity (two tenants sending `eventName: "login"` must resolve to different descriptors), ingestion auth (an API key would identify a tenant, and the engine would stamp it per row), sample isolation (cross-tenant sample access would be a breach, not an annoyance, given what payloads may contain), and AI suggestions (tenant A's samples must never inform tenant B's).

## Components

### Frontend / API (Next.js)

<!-- API shape (REST/gRPC/GraphQL?), auth, tenancy -->

Next.js — UI and API routes in one app. Owns **metadata and UI**. Not on the ingestion path.

- UI for browsing the data and authoring metric definitions and descriptors.
- CRUD for metric definitions and data descriptors (backed by the metadata store).
- Serves those definitions and descriptors to the Rust core, which fetches them to build its in-memory index.
- Query surface over the aggregations stored in ClickHouse.
- Foundation for higher layers (e.g. Grafana plugin).

**Long-lived, not serverless.** The engine polls this API every 5–10s per node, and the deferred push path needs streaming connections — neither fits a serverless model.

**Postgres access via Drizzle.** SQL-shaped and fully typed, with a thin runtime. Chosen over a heavier ORM because the snapshot endpoint is a frequently-hit read path and we want the emitted SQL to stay legible.

**UI authentication (Phase 4).** A deployment provisions one administrator credential and a separate session-signing secret. The Node-hosted Next.js app verifies that credential, then issues a short-lived, `HttpOnly`, `Secure` (outside development), `SameSite=Lax` signed cookie. Human APIs consume a capability-bearing `Principal`, not a username directly, so later permissions can refine capabilities without replacing the session boundary. Cookie-authenticated mutations additionally require a same-origin request; engine bearer credentials and browser sessions are intentionally non-interchangeable. Login attempts are serialized through a deployment-wide Postgres singleton shared by every Next.js replica. Repeated failures trigger a progressive temporary administrator lockout with `429` and `Retry-After`; a successful login after the lockout resets the failure state. Logout expires the cookie and invalid or expired sessions fail closed.

**Product visual language.** The control plane is an operator console for a data system, not a website. Chrome is minimal and permanent: a fixed left rail owns navigation, each view's header owns its title, state, and primary action, and the body is a single scroll-contained work surface. Density is high and deliberate — tabular data in real tables, monospace for anything the machine also reads (identifiers, paths, expressions, values), and hierarchy from spacing, borders, and one accent rather than oversized display type. The deep ink/navy background and the restrained orange-to-purple “sunset on the bayou” accent carry over; the marketing hero, page-length prose, and single-page stack of panels do not.

Three rules follow from that, and each is testable:

- **No view scrolls prose.** Explanation lives in one-line captions, inline field hints, and disclosure popovers. A paragraph the user must read before they can act is a design defect: if the constraint matters, encode it in the control.
- **Every view fits its viewport.** Navigation is routed, not anchored — `/`, `/query`, `/catalog`, `/descriptors`, `/metrics`, `/suggestions`, `/keys`, `/settings`. Only the work surface scrolls, and it scrolls rows, not a document.
- **A page of text boxes is the last resort.** Authoring is a guided sequence over a real event. Raw fields stay reachable behind an explicit *advanced* affordance for an operator who already knows the answer, and are never the default path.

#### Authoring Experience

A **first-class** part of the product, not a nice-to-have. Zen's TypeScript bindings mean the UI runs the same rule engine that will later evaluate the rule in Rust — so authoring feedback is exact, not an approximation.

Authoring is a **wizard over a real event**, not a form over an empty schema. The step order follows the operator's discovery process: choose the index and its concrete values, inspect what can be extracted from the resulting payload, then name and commit the metric.

1. **Event** — choose the descriptor. Selecting it immediately opens an index-value dialog populated only from that descriptor's key selectors and observed catalog facets; it never starts with a sample list. Choosing one value for each key establishes the association's [index binding](#index-bindings), automatically loads the retained payload for that exact key combination, and returns a compact descriptor/value summary before the operator continues. Match selectors are already fixed by the descriptor and are shown as context, not editable binding controls. An all-match descriptor has no value questions and loads its single retained instance directly. Advanced scheduling may widen a key to several or every observed value, but the normal path is one concrete indexed instance.
2. **Extraction** — value, filter, breakdown labels, and timestamp are authored as **paths over the loaded payload with type-ahead completion** that shows the payload's value as characters arrive. Paths are typed, not clicked: the completion list is keyboard-driven, so a known path costs three keystrokes and an unknown one costs a glance. A point-and-click JSON tree picker is explicitly rejected — slow for the expert, and it teaches the novice nothing about the path syntax that ends up in the saved definition. The value and filter fields accept any Zen expression, not only plain paths: content that does not resolve as a dotted path is evaluated live against the grounding payload through the server-side evaluator, so `duration_ms - 2` shows its computed value instead of a misleading "not present" claim.
3. **Review and identity** — only after the operator has understood the payload and extraction do they name the metric, add its optional description, choose or confirm its value type, decide whether to enable it, review the bound values and full extraction preview (value, labels, filter outcome, timestamp resolution, resulting bucket), and commit.

- **Real-time validation.** Zen's parser failures carry character offsets, so the UI surfaces them inline as the user types — the message plus a caret under the offending span — rather than failing at save time. The TypeScript binding exposes no standalone completion/intellisense API; the offsets in its structured parser failures are the character-specific reporting, and the editor renders them directly.
- **Extraction preview.** Run the in-progress definition against a sample event and show exactly what would be extracted — value, labels, whether the filter passed, and timestamp resolution plus the resulting bucket. The user commits with confidence instead of guessing and checking against live data.

This is the main argument for pairing Next.js with Zen: one engine, two runtimes, identical semantics on both sides.

Sample events for the preview come from [Event Sampling](#event-sampling) — real traffic already seen for the selected descriptor and key values, not a list the operator must browse and not hand-written JSON. Phase 4 temporarily accepted pasted JSON so authoring could ship before sampling; from Phase 8 the wizard's source of truth is the event catalog, and pasted JSON survives only as an explicitly labelled fallback when the chosen descriptor has no retained payload.

Descriptor creation starts from an **unclaimed traffic shape** in the catalog, where the operator classifies observed fields as ignored, a **key**, or an exact **match** (see [Data Descriptors](#data-descriptors)). `Ignore` is creation-time scaffolding only: ignored paths are not descriptor state and never appear when viewing or editing the saved descriptor. Saved descriptor surfaces show only the ordered key and match selectors. Typing paths and tagged scalars remains available behind the advanced affordance.


**Phase 4 collection activity is deliberately narrower than the query surface.** To make the authoring journey visibly end to end before Phase 6, an authenticated server-only endpoint reports only whether the current metric-version UUID has rows, the row count, and the latest bucket. The definition card renders `Awaiting data` or `Data received` and polls only while the page is visible. It does not return values, labels, percentiles, rollups, or chart data, and therefore does not pre-empt the Phase 6 query API. ClickHouse credentials remain on the Next.js server and the metric UUID is validated and parameterized before query execution.

### Engine / Core

Rust. Stateless. Owns the **ingestion and extraction path**.

**HTTP via `axum`** — hyper + tower on the same tokio runtime as the ClickHouse client, so there is one runtime and no bridging. Plain `async fn` handlers keep the hot path legible under a profiler, and the tower layer stack covers API-key auth, timeouts, concurrency limits, and body caps. Chosen for ecosystem fit rather than throughput: per-request cost here is dominated by JSON deserialization, Zen evaluation, and the ClickHouse ack, none of which the framework touches.

**TLS termination is an explicit deployment boundary.** The engine currently serves HTTP rather than terminating TLS itself. It may bind only to loopback by default. A non-loopback bind requires an explicit trusted-TLS-proxy mode, meaning a deployment ingress terminates TLS and reaches the engine over a private network; exposing that listener directly is unsupported because producer bearer keys would cross plaintext HTTP. The startup check and deployment documentation enforce this contract rather than relying on convention.

**Deserialization stays explicit, not hidden in an extractor.** Take the body as `Bytes` and parse it directly rather than using `Json<T>`. Deserialization is the largest per-event cost by a wide margin — ~14.8 µs against ~0.1 µs for Zen evaluation, measured on a 1.5 KB nested event — and an extractor makes it neither benchmarkable in isolation nor separable from the cost it dominates.

**Parse straight into Zen's `Variable`, with `serde_json`.** Zen's evaluation entry point takes an owned `Variable` (`zen_types::variable::Variable`), not a `serde_json::Value` — an `Rc`-based enum whose numbers are `rust_decimal::Decimal`. It implements `Deserialize`, so the request bytes go directly to it with no intermediate DOM. Building a `serde_json::Value` first and converting measured 11.9% slower, which is the one deserialization win actually on the table. (Zen's published README and docs.rs examples still show `evaluate(&json!({ … }))`; that signature does not compile on 0.55.1. Do not copy it.)

**A faster JSON parser is not a performance lever here, and no parser swap is planned.** Deserializing the same event into `Variable`, `sonic-rs` measured **+0.2%** and `simd-json` **−1.4%** against `serde_json` — inside noise, despite `sonic-rs` being ~4× faster than `serde_json` when it parses into its own native value type. Two things cancel it out: roughly half of per-event cost is building the `Variable` tree — an `Rc` allocation per string and per container, a `Decimal` parse per number, `ahash` map inserts — and that half is parser-independent; and driving a foreign `Deserialize` impl through serde's visitor callbacks strips SIMD parsers of the tape representation they get their speed from. `simd-json` also needs an owned `&mut [u8]` that it mutates in place, plus trailing padding it will reallocate to add, so it costs a copy per event to buy nothing. This was measured, not reasoned about; it is closed, not deferred.

The remaining headroom is a different shape of change. Since ~50% of per-event cost goes to materializing `Variable` nodes for fields no rule ever reads, a path-aware `DeserializeSeed` initially looked promising. The Phase 2 investigation found it is not sound with the current rule model: Zen expressions may inspect whole objects, dynamic keys, comprehensions, and functions, so the engine cannot derive a complete static path set without constraining the expression language or adding compiler-supported dependency analysis. Pruning fields speculatively would change filter/extraction semantics. Keep full `Variable` construction for correctness; revisit only if Zen exposes authoritative dependencies or BayouDB deliberately restricts rules, and benchmark that design before adoption.

**The request body limit is 16 MiB**, raised deliberately from axum's 2 MB default because producers are advised to batch. It pairs with the 10,000-event cap in [Partial Failure](#partial-failure); a request has to clear both.

- Receives events directly (`POST` today, Kafka later) — traffic does not pass through the frontend API.
- Fetches metric definitions and descriptors from the frontend API and builds/refreshes the in-memory index.
- Resolves descriptors from an incoming event.
- Looks up candidate metric definitions via that index.
- Evaluates filters and runs extraction through [Zen](https://github.com/gorules/zen)'s standalone expression language — `zen-expression` in Rust, the TypeScript bindings in the UI. Decision graphs (`zen-engine`) stay off the hot path; see [Metric Definitions](#metric-definitions).
- Writes extracted values and labels to ClickHouse.

#### Delivery Semantics

**At-least-once. Duplicates are accepted.** `AggregatingMergeTree` aggregates rather than replaces, so a duplicated event does inflate `SUM`/`COUNT`/`AVG` (`MIN`/`MAX`/`uniq` are naturally idempotent). We take that tradeoff knowingly rather than carrying dedup state in a stateless engine. No event ID is required of producers.

**The response is tied to ClickHouse acknowledgements.** ClickHouse's `async_insert` does the batching server-side — many outstanding client writes are transparently grouped into parts — so we get large-batch write efficiency without buffering in the engine and without acknowledging data before ClickHouse has accepted it. The cost is slightly higher response time, which is the right trade: the producer learns the truth.

- Group extracted rows by ClickHouse partition, then chunk them below the configured single-block limits. Submit each single-partition, single-block **write group** using `async_insert` with `wait_for_async_insert=1`.
- A write group is atomic. A request spanning write groups is **not** atomic as a whole; ClickHouse may commit each group independently.
- The response identifies committed and retryable write groups by group ID and partition, including the originating event indices. A caller should retry only source events involved in failed groups. If one source event produced outputs in both committed and failed groups, retrying it can duplicate the committed outputs; that is explicitly covered by the at-least-once contract. V1 does not promise idempotent retries.
- Return a retryable `5xx` only when no group committed. If some groups committed and others failed, return `207 Multi-Status` with each write group's status rather than implying that nothing was stored.
- Non-blocking IO throughout, so waiting on ClickHouse costs a task rather than a thread.
- **The write path uses ClickHouse's official Rust client** (`clickhouse-rs`) with `with_validation(false)` for positional `RowBinary` and transparent LZ4 compression over HTTP. The `async_insert=1` and `wait_for_async_insert=1` settings are applied per-insert as client-level settings, preserving the per-group acknowledgement contract. The `Inserter` feature is deliberately **not** used — it buffers client-side and acknowledges before ClickHouse accepts, violating the "engine buffers nothing" principle. Rows are serialized via `#[derive(Row, Serialize)]` structs whose field order matches the hand encoder's column contract; the hand encoder in `encode.rs` is retained for byte-size estimation and test-only byte-equivalence proof.
- Flush thresholds (how long ClickHouse waits to accumulate a batch) are tunable later.
- **Producers are advised to batch.** Cheaper per event on both sides.

**A write group being atomic does not make write groups independent of each other** — those are different claims, and only the first is true. ClickHouse merges *concurrent* async inserts into a single server-side flush block, and which groups share a block is the server's decision and varies between runs. The distinction worth holding is where a fault occurs: a **per-entry fault**, such as a malformed entry in one group, isolates cleanly to that group; a **flush-time fault**, a failure writing the shared block, fails every group that happened to land in that block. A group can therefore fail for reasons that have nothing to do with its own contents.

None of which changes the contract above. Each group either committed or it did not, and `207 Multi-Status` reports which — accurately and per group, from the acknowledgements actually received. What it does not promise is fault isolation between groups: correlated failure is acceptable and expected, while inaccurate reporting would not be. A caller retries what the response says failed rather than reasoning about which groups ought to have been affected. This is also not tunable from the client — async-insert queue keys normalize away SQL comments and `log_comment`, so nothing the engine sends can force groups into separate blocks. Measured against a live server; there is no setting to go looking for.

**When ClickHouse is unavailable, the failure is reported to the client** so it can retry. No disk buffering, no silent drops. This closes the loop with at-least-once: retries are exactly how events survive an outage, and duplicates from those retries are the accepted cost.

Note this differs deliberately from the frontend-API-down behavior, where the engine serves a stale index and keeps ingesting. Definitions going stale degrades gracefully; metric writes vanishing does not.

**An unparseable request body is rejected as a whole with a 4xx.** Per-event rejection applies only after the body parses successfully; see [Partial Failure](#partial-failure).

#### Ingestion Auth

**API keys, distributed in the engine snapshot the engine already polls.** Keys are generated in the UI, stored hashed in Postgres, and ride along with the snapshot. Revocation is idempotent: the first revoke bumps the snapshot once, while repeats report the already-revoked state without another bump. Revoked keys remain visible to humans as safe audit metadata (ID, name, prefix, and timestamps); plaintext and digests are never listed.

**Key and hash format.** An ingestion key is `byu_` followed by 32 cryptographically random bytes encoded as unpadded base64url (256 bits of entropy). The control plane shows the plaintext once, stores only its SHA-256 digest as 64 lowercase hexadecimal characters plus a short non-secret display prefix, and sends only the digest in snapshots. SHA-256 is deliberately a fast digest here, not a password KDF: these are uniformly random machine credentials with enough entropy to make an offline dictionary attack infeasible, while every ingest request must be checked on the hot path. The engine hashes the presented key locally and compares fixed-size digests in constant time. The key format and snapshot field name identify SHA-256 explicitly so a future algorithm can be introduced without silently reinterpreting existing validation material.

This works out well against the alternatives:

- No database lookup on the hot path — the engine validates against a set it already holds in memory, so the "engine never touches Postgres" rule survives.
- No JWT infrastructure, and no token-refresh flow pushed onto machine producers, who are generally better served by a long-lived credential.
- Revocation lands within one poll interval (5–10s), which is a reasonable ceiling.
- Reuses distribution machinery that exists anyway rather than adding a second channel.

JWT remains the fallback if revocation latency ever needs to be zero — its advantage is needing no distribution at all, at the cost of genuinely awkward revocation. Revisit then, not now.

#### Definition Sync

The engine polls the frontend API for definitions and descriptors — it does **not** connect to Postgres, and there is no push channel in v1.

- Poll the engine-only snapshot endpoint (`GET /api/engine/snapshot`) every 5–10s, with jitter so N nodes don't wake together. Send the last global snapshot version as an ETag; return `304` only when that version is unchanged.
- Snapshot schema v2 carries definitions with descriptor associations, ordered labels and timestamp configuration; descriptors with ordered typed selectors; and **hashed ingestion API keys** — see [Ingestion Auth](#ingestion-auth). Every component is read in one read-only repeatable-read Postgres transaction and explicitly ordered. A matching ETag remains a singleton version read only.
- Deployment is engine-first: the engine temporarily accepts schema v1 through the Phase 2 flat evaluator and schema v2 through the descriptor index. The migration to v2 bumps `snapshot_version` once so an existing v1 ETag cannot hide the changed serialized contract. Remove v1 compatibility only after the control plane rollout is complete.
- Polling disables redirects so the service credential is never forwarded to an unvalidated target, and applies finite connect/request timeouts plus a strict response-size cap. A stalled or oversized control-plane response is a failed refresh: retain last-known-good and retry on the normal jittered schedule.
- Replacement is monotonic at the atomic store boundary. Concurrent refresh attempts may compile concurrently, but an older version can never overwrite a newer installed snapshot.
- The version covers **every serialized snapshot component**. Creating, editing, disabling, or deleting a definition or descriptor; changing sampling configuration; and adding or revoking an ingestion key all bump one global monotonic `snapshot_version` in the same Postgres transaction as the change.
- On change, fetch the **full snapshot**, rebuild and AOT-compile the index, and swap it atomically.
- Definitions are authored by humans in a UI, so seconds of propagation delay is acceptable.

Why snapshot-and-swap rather than applying incremental deltas: **deletes**. A missed create is benign — the metric starts a little late. A missed delete means the engine keeps extracting and writing a metric the user removed, indefinitely and silently. Rebuilding from a snapshot handles deletion by absence, so there is no delete event to miss. At tens-to-thousands of definitions the snapshot is small enough that this costs nothing.

If the API is unavailable, the engine keeps serving its last-known-good index and continues ingesting. Stale definitions are strictly better than dropped events.

**The snapshot endpoint has service authentication from the day it is introduced.** Each deployment provisions a separate high-entropy engine sync credential through its secret manager and configures it on both the Next.js control plane and every engine replica. Engines send it as a bearer credential over TLS; the API authenticates it before reading snapshot data. This credential is not an ingestion API key, is never included in the snapshot, and is not replaced by browser session/UI authentication. Private network placement is additional defense, not the authentication mechanism.

<!-- Open: staleness ceiling — is there a point where the engine should alarm, or refuse, rather than run on an old index? -->

**Deferred: push-based propagation.** If sub-second propagation is ever wanted, add an authenticated `GET /api/engine/snapshot/watch` stream (SSE or gRPC) using the same engine service credential, with the API using Postgres `LISTEN/NOTIFY` internally to sync its own replicas. Engines keep the polling loop as a backstop at a longer interval. Notably, `LISTEN/NOTIFY` is fire-and-forget — notifications reach only currently-connected listeners, so a restart or failover loses them permanently. That makes it a latency optimization layered on polling, never a replacement for it.

### Database — Metadata Store (Postgres)

System of record for metric definitions, data descriptors, hashed ingestion API keys, and the config the engine needs to build its in-memory index.

- Written by the frontend API when a user authors or edits a definition or descriptor.
- Read by the frontend API when serving snapshots to the engine (see [Definition Sync](#definition-sync)).
- **Not** on the ingestion hot path — the engine never connects to Postgres directly, not even for change notifications.

Use a singleton monotonic `snapshot_version`. Every application transaction that changes anything serialized into the engine snapshot bumps it before commit, and the endpoint reads the version and corresponding snapshot from one consistent Postgres transaction. This prevents a descriptor edit, sampling change, or key revocation from being hidden behind a definition-only ETag. Direct database mutations are unsupported unless they also bump the version; test fixtures use the same transactional mutation helper as the API.

Low volume and transactional: definitions number in the tens to thousands, change rarely, and benefit from real constraints and referential integrity between descriptors and the definitions that reference them.

**Definition identity is two UUIDs with different lifetimes.** `metric_definitions.id` is the stable logical identity used by the UI and by descriptor-index deduplication. Each row in `metric_definition_versions` has its own UUID `id`, which is the `metric_id` written to ClickHouse. Non-breaking edits update the current version row and retain that UUID. Data-incompatible edits mark it non-current and mint the next positive integer version with a fresh UUID. The integer version is audit/display metadata, never part of the ClickHouse key. This keeps the analytical identity fixed-width while preserving coherent history across breaking edits.

The mutation boundary enforces that distinction rather than asking callers to remember it. Application code uses constrained create/non-breaking/breaking operations inside the snapshot transaction helper, and Postgres rejects in-place changes to breaking fields (`value_expression` and `value_type`) as defense against direct or future application updates. A breaking operation retires the current row and inserts the next version with a fresh UUID in one transaction and one snapshot-version bump.

### Database — Analytical Store (ClickHouse)

ClickHouse, using AggregatingMergeTree for dynamic aggregations. Written by the engine, read by the frontend API's query surface.

- **Numeric values** are materialized as separate aggregate columns (MIN, MAX, SUM, AVG, percentiles, etc).
- **String values** support aggregations such as COUNT DISTINCT via `uniq` (ClickHouse's hybrid HLL).

Rows arrive pre-bucketed — the engine rounds the timestamp to the metric definition's granularity before writing (see [Granularity & Timestamps](#granularity--timestamps)), so the table itself has no granularity logic.

Ordered by `(tenant_id, metric_id, bucket_ts, label_hash)` — so ClickHouse's aggregation scan rolls rows up to the lowest defined granularity automatically, and the API layer rolls them up further from there. `tenant_id` leads and is constant in v1; see [Tenancy](#tenancy) for why it is reserved rather than omitted.

**Partitioned by `toYYYYMM(bucket_ts)`** — monthly, for two reasons pulling the same way. [Late arrival is unbounded](#non-goals), so events may land in arbitrarily old buckets; monthly keeps the partition count bounded rather than letting it grow with how far back producers reach. And coarser partitions stop a batch spanning a time range from shattering into many single-partition write groups, which is the unit the write path chunks by.

A second, much smaller table holds raw event samples for the authoring UI — see [Event Sampling](#event-sampling).

#### Required Query Shapes

The query API is specified later, but the storage layout has to support these from day one. They are the real constraints on the table design:

1. **Scan a metric** over a time range.
2. **Roll up by partial labels** — a metric stored by `(region, platform)` queried by `region` alone.
3. **Roll up to a coarser bucket** — 5s rows aggregated to 5min.
4. **Filter by label criteria** — equals, not equals, not like, etc.
5. **Scan multiple percentiles** — p50 and p99 from the same read.

Two consequences worth locking in early, because they are expensive to retrofit:

**Percentiles need one flexible state, not a column per percentile.** Requirement 5 rules out storing `p50` and `p99` as separate fixed aggregates — that decides the available percentiles at write time forever. Store a single mergeable sketch state instead and extract any percentile at read time. Same storage, no commitment.

Two candidates, and the difference matters more than it looks:

- `quantilesTDigest` — more established, most accurate at the extremes, less precise mid-distribution. Accuracy varies by quantile.
- `quantilesDD` — ClickHouse's DDSketch implementation, which guarantees a **relative** error bound uniformly across all quantiles.

**Decided: `quantilesDD` at relative accuracy `0.01`.** For latency-shaped data the error statement stays simple — every percentile is within ε, so "p99 is 1000ms ±1%" is a claim we can actually make, whereas with t-digest the honest statement depends on which quantile was asked for. Both merge correctly under `AggregatingMergeTree`, so this stayed a tuning choice rather than a structural one.

The choice had to survive the obvious objection to it. An `AggregateFunction(quantilesDD(0.01, 0.5), Float64)` column looks like it bakes its percentile levels into the column type, which would defeat requirement 5 outright. It does not: the declared levels are **nominal**, and `quantilesDDMerge` honours the levels it is given at read time. Verified against a column declared with nominal level `0.5` — reading p99 alone returned 9801, not the ~5000 a genuinely pinned type would have forced — and eight arbitrary levels read from one stored state came back within 1.4%.

**The sharp edge is the accuracy parameter, and it is a writer-discipline problem rather than a schema one.** ClickHouse does not validate relative accuracy on insert. A state built at a different accuracy is accepted silently, and on merge the coarser mapping governs — permanently, because the finer state's resolution is already gone. Measured: a `0.2` state merged with a correct `0.01` state yields the `0.2` answer, no error raised, and nothing server-side able to detect that it happened. Since there is no constraint to lean on, the engine carries the accuracy in a newtype rather than passing a bare float around. A comment would not have been enough.

**Partial-label rollup, mechanically.** Rewrite the grouping key on scan, dropping keys not part of the requested rollup:

```
{"platform": "PC", "region": "US"}   -- stored
{"region": "US"}                     -- projected, when rolling up by region alone
```

Then group by the projection. In ClickHouse over a `Map` that is a `mapFilter` on the key set, which means **the `Map` representation is sufficient for requirement 2** — no discrete label columns needed, and no need for the sort key to enumerate labels.

**The projection must happen at query time, from the full stored `Map`.** No precomputed key can substitute for it, because hashes do not compose: `hash({"region":"US"})` is not derivable from `hash({"platform":"PC","region":"US"})`. Any design that stores only a digest of the label set makes arbitrary partial rollup impossible.

#### What `label_hash` Is Actually For

Given the above, the `label_hash` in the sort key is easy to misread. It does no work on reads — rollup never consults it. Its job is **merges**: `AggregatingMergeTree` collapses rows sharing a sort key, so `label_hash` is what makes two writes carrying the same `(metric_id, bucket_ts, label set)` recognize each other as the same series and combine their aggregate states. Without it in the `ORDER BY`, identical series would never collapse and the table would grow one row per write.

That makes hash width a **correctness** concern rather than a performance one. A collision merges two unrelated series into one, silently and irreversibly — arguably the worst failure mode in the system, since the resulting number looks perfectly plausible and there is no artifact left to debug. At 64 bits, collision probability crosses into non-negligible territory around 10⁸ distinct series. **Prefer a 128-bit hash**; the extra 8 bytes per row are irrelevant next to the aggregate states, and it removes the concern entirely rather than making it unlikely.

ClickHouse **data-skipping indices work on `Map` keys and values** (e.g. a bloom filter over `mapKeys(labels)`). Phase 6 additionally stores a correlated, length-prefixed `key=value` bloom expression for positive equality predicates. Negative predicates are semantically supported but are not claimed to skip granules: a bloom filter cannot prove that every row in a granule fails a negative condition.

#### Aggregate Vocabulary: Candidates Beyond v1

v1 stored seven states: `min`, `max`, `sum`, `count`, `avg`, `quantilesDD` for numerics and `uniq` for strings. It now stores ten — `argMin`, `argMax` and `varPop` were added and `uniq` became `uniqCombined(14)` (see [migrations 0011–0017](./migrations/clickhouse/) and [plans/metrics-aggregate-vocabulary.md](./plans/metrics-aggregate-vocabulary.md)). This subsection records what else was evaluated and why, because the question "can we add function X?" has a *structural* answer here that is easy to get wrong. Findings below were measured against ClickHouse **26.3.17.56**, the same server the percentile decisions were verified on.

**The admission test.** A ClickHouse aggregate is offerable by BayouDB only if it passes all four:

1. **It has a mergeable `AggregateFunction` state.** `metrics` is AggregatingMergeTree; a read is always `-Merge` over partial states.
2. **It is invariant to how observations are split across blocks.** This is the one that eliminates otherwise-attractive candidates, and it is not the same as criterion 1. `async_insert` batches many client requests into one block before the view runs, N stateless engine replicas write the same series concurrently, and [late arrival is unbounded](#non-goals). So the partial states for one `(metric_id, bucket_ts, label_hash)` carry **arbitrary, interleaving subsets** of that series' observations. Any function whose answer depends on that split is silently wrong.
3. **Its arguments come from what a definition extracts** — today exactly one scalar, `Float64` or `String`. Anything needing a second correlated value, a weight, or an event-level timestamp requires a write-path change, not just a column.
4. **Its state size is bounded independently of cardinality.** [Static schema](#static-schema-not-per-metric-ddl) means a new column is paid by *every* series of *every* metric, and [cardinality is not enforced](#non-goals). An unbounded state turns a cardinality mistake into a storage incident.

**Rejected on criterion 2 — silent, merge-order-dependent corruption.** Two candidates look ideal and are not. Both were measured; both fail the way this repo cares about most, producing a plausible number with no artifact to debug.

- **`deltaSumTimestamp` — the counter-increase function, unsafe here.** It exists precisely for pre-bucketed materialized views that lost their unrounded timestamps, so it reads as purpose-built for BayouDB. Its actual merge contract is narrower: partial states must cover **non-overlapping** time ranges. It splices endpoints between states but only sorts *within* one. Measured on four observations of a monotonic counter (10, 20, 30, 40; true increase 30): one block → 30; shuffled inside one block → 30; two blocks over disjoint ranges, later first → 30; one observation per block → 30; **two blocks whose ranges interleave → 20.** `OPTIMIZE ... FINAL` does not repair it, because the information is already gone from the partial states. Interleaving is the *expected* shape under `async_insert`, so this function cannot be offered. Counter semantics, if wanted, must come from `argMax − argMin` (reset-blind, and say so) or from producers sending deltas.
- **`histogram(N)` (parametric) — bin borders are not stable.** Storable and mergeable, but the streaming-decision-tree borders depend on the split. Measured on the same 10,000 uniform values in `[0,1000)`: as one state, bin lower bounds `[0, 152, 342, 568, 794]` with heights `[1462, 1897, 2333, 2301, 2008]`; as 40 states, bounds `[0, 261, 480, 680, 860]` with heights `[2730, 2075, 1995, 1900, 1300]`; as 500 states, bounds `[0, 245, 463, 674, 869]`. Final-bin height varies by ~1.5×. `quantilesDD` already answers distribution questions with a *stated* relative error bound, which is strictly better than an adaptive histogram whose bin borders the reader cannot know.

**Rejected on criterion 3 — the parametric funnel/sequence family needs a data model we do not have.** `sequenceMatch`, `sequenceCount`, `sequenceMatchEvents`, `windowFunnel`, `retention`, and `sequenceNextNode` were all confirmed **storable and mergeable** as `AggregateFunction` columns, and order-independent on a simple two-event fixture — so mergeability is *not* what blocks them. What blocks them is shape: each needs (a) an event-level timestamp, (b) several boolean *conditions* evaluated per event rather than one extracted scalar, and (c) grouping by **entity** (`user_id`), not by label set. A definition extracts one value; labels are a cohort dimension. Putting `user_id` in `labels` to get entity grouping means one stored row per user per bucket — precisely the cardinality explosion the design declines to enforce against. Funnel and retention analytics are a **different product surface** over raw events, not an aggregation to bolt onto `metrics`. Treat this family as out of scope rather than pending.

**Viable and cheap — one extra ingest column unlocks the gauge class.** The engine already computes the unrounded event timestamp before rounding it to the bucket, then discards it. Carrying it on the ingest row makes `argMax(value, ts)` and `argMin(value, ts)` available: **last** and **first** observation in a bucket. That is the standard read for a *gauge* (queue depth, temperature, connection count), and today the vocabulary has no way to express it — `avg` over a bucket is not the same claim, and for a gauge it is usually the wrong one. Both are interleave-safe: verified returning the single-block answer when partial states overlap in time, unlike `deltaSumTimestamp`. Cost is 18 bytes of state per series each, against 80.6 for the existing `num_quantiles`.

**Two caveats on that, both load-bearing.** `deltaSumTimestamp` refuses `DateTime64` (`must be Int, Float, Date, DateTime`), so any integer ordering key has to be epoch **milliseconds**, not a `DateTime64`; second resolution is unusable when the finest granularity preset is 5s. And **`argMax` tie resolution is arrival-order dependent and can change after a background merge.** Measured with three observations sharing one timestamp, differing only in arrival order: `10`, `30`, and `10` before `OPTIMIZE FINAL`; the third became `20` after. A gauge that silently changes value when a merge runs is not a contract. The fix is a strictly unique ordering key — `argMaxState(value, (event_ms, seq))` with a per-observation sequence number resolved all three arrival orders to the same answer, stable across the merge, for 26 bytes instead of 18.

**Viable and cheap — dispersion, for one column.** `varSamp` is interleave-invariant and one state answers all four dispersion questions: `varSamp` directly, `varPop` as `varSamp·(n−1)/n` using the `count` already stored, and both standard deviations as their square roots (verified identical to the direct `varPop`/`stddevPop` to nine decimals). So "is this metric stable or erratic?" costs **one** 24-byte column, not four. This is the cheapest genuinely new numeric capability available.

**`first`, `last`, `variance` and `stddev` shipped**, bundled with the `str_uniq` swap below, in migrations 0011–0017. The execution breakdown is [plans/metrics-aggregate-vocabulary.md](./plans/metrics-aggregate-vocabulary.md). Two details settled there changed the shape above: the ordering key is the composite `(event_ts, value)`, because `extract_row` supplies whole **seconds** and a 5s bucket therefore ties constantly, and the tuple is a *total* order on observable rows — so no per-observation sequence number and no cross-replica coordination, at 22 bytes rather than 18; and the stored state is `varPop`, not `varSamp`, because `varSamp` is `nan` at *n* = 1 and the query service rejects non-finite values as upstream corruption. Sample variance stays derivable as `varPop · n/(n−1)` from the stored `count`.

**Viable and high-value — `topK` is the missing string aggregation.** String metrics currently support exactly one aggregation, `approx_distinct`, which answers "how many distinct values" but never "**which** values". `topK(n)` answers the question users actually ask of a string metric — top error codes, endpoints, user agents — and it is the rare approximate function whose state is genuinely **bounded**: measured 399 → 1,125 → 1,159 → **1,189** bytes as per-series distinct values went 5 → 50 → 500 → 5,000, because the reservoir caps at a multiple of `n`. It is faithful where it matters: with `z`×10,000, `y`×5,000, `x`×2,500 against 20,000 singleton noise values it returned exactly `['z','y','x']`, both computed directly and merged from 40 interleaved partial states. Ranking below the true heavy hitters is arbitrary, so `n` should be presented as "top n", never as a ranked tail. `topKWeighted` is the variant to use if a row ever carries multiplicity.

**Rejected on criterion 4 — unbounded state.** Same measurement sweep, per-series serialized state bytes at 5 / 50 / 500 / 5,000 distinct values: `uniqExact` 81 → 801 → 8,002 → **80,002**, and `entropy` 121 → 1,201 → 12,002 → **120,002**. Both are linear in cardinality with no ceiling. Neither is worth a column in a table with no cardinality enforcement. `groupUniqArray(N)` is capped but strictly worse than `topK` at the same cost.

**`uniqUpTo(N)` (parametric) is nearly free and answers a different question.** It is **exact** at or below `N` distinct and saturates to a 1-byte state above it (measured: 41 bytes at 5 distinct, 1 byte at 50 and beyond, for `N = 10`). That makes it the cheap way to ask "did at least N distinct values occur?" — a gate, not a count. Worth having only if that predicate is wanted; `uniq` already covers magnitude.

**A hazard in the vocabulary v1 shipped: `str_uniq` was the least bounded column in the table.** `uniq` is exact in its hash-set phase and only then degrades, so its state grows ~4 bytes per distinct value before capping: measured 20,003 bytes at 5,000 distinct values per series, 200,000 at 50,000, and ~249,708 at 1,000,000 — roughly a 250 KB ceiling **per series per bucket**. That was three orders of magnitude above every other column here and it landed on exactly the high-cardinality string metric an operator is most likely to create by accident. **Closed by [0015](./migrations/clickhouse/0015_swap_str_uniq_to_uniq_combined.sql)**, which swapped the column to `uniqCombined(14)`; the reasoning is below. It bounds the column but does not substitute for [cardinality enforcement](#knowingly-shipping-without), which is still not done.

**`uniqCombined(P)` is the replacement, and it trades a larger small-cardinality state for a bounded worst case.** Not strict dominance — be precise about which way each regime runs. `uniqCombined` is parametric (`P` is the HLL precision, default 17) and *adaptive*: an exact small set, then a hash set at 8 bytes per value, then a fixed HLL of `2^P · 6` bits. `uniq`'s hash set is 4 bytes per value, so **`uniq` is about 2–3× smaller until the HLL switch** and unbounded after it, while `uniqCombined(P)` is capped from the switch onward. Serialized state bytes per series against distinct values per series, and error against the exact answer:

| distinct/series | `uniq` (current) | `uniqCombined(12)` | `uniqCombined(14)` | `uniqCombined(17)` | `uniqHLL12` |
| --- | --- | --- | --- | --- | --- |
| 1 | 6 | 10 | 10 | 10 | 10 |
| 50 | 202 | 402 | 402 | 402 | 2,651 |
| 1,000 | 4,003 | 3,291 | 12,499 | 8,003 | 2,651 |
| 10,000 | 40,003 | 3,291 | 12,499 | 98,505 | 2,651 |
| 1,000,000 | **249,708** | **3,291** | **12,499** | 98,505 | 2,651 |
| error at 10⁵ / 10⁶ | 0.34% / 0.11% | 2.1% / 2.7% | **0.39% / 0.25%** | 0.32% / 0.03% | 1.2% / 0.08% |

**`uniqCombined(14)` is the pick, and its crossover against `uniq` is around 3,000 distinct values per series.** Below that `uniq` is 2–3× smaller (202 against 402 bytes at 50 distinct; 4,003 against 12,499 at 1,000). Above it `uniqCombined(14)` is capped while `uniq` keeps growing: 12,499 against 20,003 at 5,000, against 40,003 at 10,000, and against 249,708 at 10⁶ — a **20× smaller worst case** at comparable error (≤0.7% measured across 10³–10⁶). That is the right side of the trade for a system that does not enforce cardinality: it gives up bytes in the cheap regime, where the absolute numbers are trivial, to bound the expensive one. `uniqCombined(12)` caps at 3,291 bytes and crosses over near 800 distinct, but its 2.1–2.7% error exceeds the ~1% accuracy posture `quantilesDD`'s 0.01 already set for this system.

**This shipped as a drop-and-add, not a conversion.** `ALTER TABLE ... MODIFY COLUMN` between the two types is refused (`Code: 70 CANNOT_CONVERT_TYPE`), so there is no silent-reinterpretation hazard and also no in-place path: 0015 drops the column and adds it back, discarding history. That is why the swap was bundled with `first`/`last`/`variance`, which force a truncate of their own — one truncate and one materialized-view window instead of two.

Two properties make this safe to adopt. It is merge-invariant: 50,000 distinct values written as 200 interleaved blocks and merged read **49,775**, bit-identical to the same data as one block. And unlike `quantilesDD`, whose relative accuracy is silently accepted and silently corrupts, `uniqCombined`'s precision is **structural and server-enforced** — reading a `uniqCombined(14)` state with `uniqCombinedMerge(12)` or `(17)` fails with `Code: 43 ILLEGAL_TYPE_OF_ARGUMENT` rather than returning a plausible wrong number. Precision is therefore a schema decision a writer cannot drift. (The diagnostic is unhelpfully rendered as "`uniqCombined` instead of `uniqCombined`" — the server omits the parameter — so the message says the types differ without saying how.)

`uniqTheta` is not competitive: its serialized size is non-monotonic (42,323 bytes at 10⁴, 35,483 at 10⁵, 32,795 at 10⁶) at 0.7–2.3% error. `uniqCombined64` differs from `uniqCombined` only in using 64-bit hashes, which matters above ~4×10⁹ distinct values — irrelevant at these cardinalities, and it measured identically to `uniqCombined` at equal precision.

**Two gaps found in the current vocabulary while evaluating.**

- **String metrics cannot be counted.** The string view writes only `uniqState`, so `countMerge(num_count)` is 0 for a string metric and "how many events did this metric see?" is unanswerable — the Query API contract offers `approx_distinct` and nothing else. The fix is not free, though it looks it: `num_count` currently does **two** jobs, the numeric observation count *and* the discriminator that says "this row is not numeric" ([0001](./migrations/clickhouse/0001_create_metrics.sql) relies on `countMerge(num_count) = 0` for exactly that). Making strings countable means separating those two jobs first — a `str_count` column, or an explicit value-type discriminator — not just adding `countState()` to the string view.
- **`num_avg` is exactly redundant.** `avgMerge` is **bit-identical** to `sumMerge / countMerge`, verified over a merge of 977 partial states. It is retained as a corruption canary — `crates/bayou-engine/tests/support/mod.rs` used to call it load-bearing on the grounds that it cannot be derived, which is mathematically not so, and now says why it is actually kept. That is a defensible reason, but it means a new numeric column can be paid for out of the existing budget if one is ever needed: `sumCount` fuses sum and count into a single 9-byte state, so `sumCount` + dropping `num_avg` funds another column outright.

**Needs a second extracted value — not evaluated further until a definition can produce one.** `argMin`/`argMax` over a *different* field (the id of the slowest request), `avgWeighted` and `quantilesExactWeighted`, `corr`/`covarPop`/`simpleLinearRegression`, `maxIntersections` (peak concurrency from start/end pairs), `intervalLengthSum` (total covered time), and `sumMapFiltered` (parametric; a whole sub-dimension inside one series, avoiding label-set explosion) all pass criteria 1, 2 and 4 but require the definition model to extract more than one value per event. That is a [Metric Definitions](#metric-definitions) change, and it should be driven by a wanted capability rather than by the availability of these functions.

**The 26.3 native time-series family does not reshape the vocabulary.** ClickHouse 26.3 ships a Prometheus-oriented family — `timeSeriesLastTwoSamples` plus the `timeSeriesRateToGrid` / `DeltaToGrid` / `InstantRateToGrid` / `InstantDeltaToGrid` / `ResetsToGrid` / `ChangesToGrid` / `DerivToGrid` / `PredictLinearToGrid` / `ResampleToGridWithStaleness` grid functions, and `quantilesPrometheusHistogram`. Its documented pattern is a pre-bucketed AggregatingMergeTree resample table fed by a materialized view, which is exactly this architecture, so it deserves a specific verdict rather than a shrug. **It adds one capability class and touches nothing else.** It is also gated behind `allow_experimental_time_series_aggregate_functions` (equivalently `allow_experimental_ts_to_grid_aggregate_function`), so none of it is adoptable yet.

**What it would genuinely add: the counter class.** `rate`, `increase`, `delta`, `irate`, `idelta`, reset counting, `deriv`, `predict_linear` — the vocabulary v1 has no way to express, and the gap `deltaSumTimestamp` fails to fill. `timeSeriesLastTwoSamples` is the storable half and it **passes the admission test where `deltaSumTimestamp` fails**: fed the same four samples once as a single block and once as two interleaved blocks, both returned the same pair, because the state is a top-2-by-timestamp and its merge is therefore order-independent. Its state is bounded at **36 bytes** by construction — never more than two samples. The read half also works off stored states: `timeSeriesResetsToGrid` detected an injected counter reset (`150 → 10`) as `[0,0,1,0]`, and `timeSeriesRateToGrid` compensated for it rather than emitting a negative rate, while `timeSeriesDeltaToGrid` did not compensate — correct Prometheus semantics for each.

**What it does not change.** `min`, `max`, `sum`, `count`, `avg`, `quantilesDD`, `uniq` and the `topK`/`varSamp` candidates above are all untouched and all still required; nothing here subsumes them. The grid functions cannot be **stored** at all: the grid is baked into the column type as absolute epoch literals — `AggregateFunction(timeSeriesRateToGrid('1798761600', '1798761660', '15', '60'), DateTime, Float64)` — so a stored grid column would pin one wall-clock query window into the schema forever. They are strictly read-time. And it does not remove the prerequisite: it needs the unrounded event timestamp on the ingest row, the same single write-path change `argMax`/`argMin` need.

**The blocker is not the function, it is that rate does not compose with label rollup.** [Partial-label rollup](#required-query-shapes) is requirement 2 and the central read shape: `mapFilter` then `GROUP BY` the projected `Map`, which merges states **across different series**. A last-N-samples state is only meaningful at full-series grain. Measured with two monotonic counters in one bucket — `region=us` rising 100 → 130 (increase 30) and `region=eu` rising 500 → 515 (increase 15), so the correct region-less rollup is **45** — merging the two states yielded `[(00:00:29, 130), (00:00:28, 515)]`, the two newest samples drawn from *different series*, giving an `idelta` of **−385**. Computing per full series and summing afterwards gave 45. This is arithmetic, not a ClickHouse defect: `rate(sum(x)) ≠ sum(rate(x))` once series reset or appear, which is why PromQL spells it `sum(rate(x[5m]))` and never the reverse.

So adopting the counter class means **every counter read becomes two-level** — aggregate at full-series grain, then roll up — which is a different query plan from the single `GROUP BY` the API issues today, and it collides with the series budget: the Phase 6 benchmark shape recorded at the end of this section collapses 10,000 stored series into 256 projected ones, and a counter read would have to materialise all 10,000 per-series rates before projecting, under a 1,000-series cap. That is a capacity and contract change, not a column.

**One more honesty constraint.** Keeping two samples per bucket is lossy whenever a producer emits more than twice per bucket, and the loss is silent. On one series with three samples per 30s bucket, `timeSeriesDeltaToGrid` read `[15.7, 54.5, −150, 54.5]` from the stored states against `[25.7, 51.7, −103.4, 51.7]` from the raw samples — the same shape, materially different numbers. BayouDB never stores raw samples, so "raw" is not a baseline it can offer, but it means any counter answer is a function of how many observations happened to land in a bucket. Adopting this family therefore requires stating a resample resolution as part of the contract, not just adding a column.

**Read-side, no schema change: `largestTriangleThreeBuckets` (`lttb`).** Downsamples a series to `n` points while preserving visual shape, far better than naive bucketing. It operates on already-merged rows, so it needs no state and no column — relevant only to the 50,000-point response cap and to Grafana panels asking for more points than a panel can draw. A presentation concern, listed here so it is not mistaken for a storage decision.

#### Query API v1 contract

The aggregate read surface is `POST /api/query/v1`. It is server-only: callers authenticate either with the existing browser session carrying `queries:read`, or with a distinct `byq_` machine credential whose SHA-256 digest appears in the deployment's revocable `BAYOU_QUERY_KEY_SHA256` allow-list. Query credentials are never ingestion keys or engine-sync credentials. Authentication and capability checks happen before metadata or aggregate access.

A request selects one logical definition UUID and `version: { mode: "current" | "number" | "all", number?: positive integer }` (default: current), a half-open UTC `[from,to)` range, an optional output bucket in whole seconds, one aggregation, an ordered label projection, and label filters. Current selection does not expose a soft-deleted definition; an explicit number remains reachable for authorized historical investigation, while `all` includes every version of a live definition. Responses identify every selected metric-version UUID and integer version. Mixed value types are rejected rather than coerced.

Numeric aggregations are `count`, `min`, `max`, `sum`, `avg`, `first`, `last`, `variance`, `stddev`, and `percentiles`; string metrics support only `approx_distinct`. Percentiles are finite numbers strictly between 0 and 1, at most 8 per request, deduplicated and sorted, and are read with one `quantilesDDMerge(0.01, ...)(num_quantiles)` call. The fixed `0.01` is rendered by trusted code; user percentile text is never rendered.

`variance` and `stddev` are **population** statistics over the observations in the output bucket, both read from one stored `varPop` state — `stddev` is its square root, not a second column. Population rather than sample is a contract decision, not a default: `varSamp` is `nan` at *n* = 1, a one-observation bucket is routine at 5s granularity, and the service rejects non-finite values as upstream corruption, so a sample state would turn an ordinary sparse series into a 500. Sample variance stays derivable as `variance · n/(n−1)` from `count`. `first` and `last` are the bucket-opening and bucket-closing observations, ordered by the composite `(event_ts, value)`: the smaller value wins a timestamp tie for `first` and the larger for `last`, which makes the answer independent of arrival order and stable across background merges. `approx_distinct` reads `uniqCombinedMerge(14)(str_uniq)`; the precision is named in the migration and in the SQL builder, and a mismatch is a loud `ILLEGAL_TYPE_OF_ARGUMENT`, never a wrong number.

Ranges must use canonical ISO-8601 UTC timestamps ending in `Z`, round-trip exactly through the UTC calendar (so impossible dates and `24:00:00` normalization are rejected), are half-open, non-empty, and at most 31 days. The output bucket defaults to each selected version's stored granularity and must be at least that granularity and an exact multiple of it. A history request whose versions cannot share the requested bucket is rejected; historical coarse data is never presented at finer detail. The browser loads each selected version's labels, value type, and stored granularity before constructing controls, rather than applying the current version's metadata to history. `all` is capped at 64 versions and executes as one ClickHouse query over individually typed UUID parameters, with one request-wide 10-second/256 MiB/8 MiB transport budget. At most 1,000 output series and 50,000 total points are returned.

`groupBy` contains only declared output-label names, without duplicates. Its order does not affect identity: labels are projected with `mapFilter`, grouped by the exact projected `Map`, and emitted with UTF-8 key ordering. An empty projection is the global rollup. `label_hash` and projected hashing are never used on reads.

Filters likewise name declared labels, and every filter is set membership rather than scalar comparison: it carries 1 through 50 unique values, and an empty value set is rejected because `in []` matches nothing and `not_in []` matches everything. `in` requires a present key whose value is in the set. `not_in` and `not_like` include a missing key, but an explicitly present empty string remains a value. `not_like` tests every value as an independent pattern and keeps a row only when it matches none of them, using ClickHouse SQL-LIKE semantics: `%` matches any sequence, `_` one character, and backslash escapes the next wildcard/backslash. Positive membership is still granule-skippable: it renders `hasAny` over the correlated length-prefixed key/value bloom expression, so a granule survives only if it holds one of the requested pairs, and single-value membership is exactly the former positive-equality predicate. Values and patterns are typed `Array(String)` parameters, never SQL fragments. Typed parameter values are sent as multipart POST fields rather than URL parameters, so metric IDs, ranges, labels, and filter values do not enter proxy/access-log request targets; only the database name and fixed execution settings remain in the internal URL.

An optional `excludeInProgress` boolean (default false) drops output buckets whose interval has not yet ended — a bucket `[B, B+W)` is withheld while `now < B + W`. This serves live dashboard clients (Grafana) where a half-filled current bucket reads as a misleading trough; manual queries keep the raw current value. Late-arriving data for already-complete buckets is unaffected, and historical ranges see no change because no bucket is in progress. The Grafana datasource exposes this as a per-datasource toggle so a live panel never shows a partial bucket.

The stable success envelope is `{ apiVersion: "v1", definitionId, from, to, series }`; each series carries `metricId`, `version`, a deterministically ordered label object, and ascending points. Scalar points use finite JSON numbers; percentile points use an object keyed by canonical percentile text. Empty results are `series: []`, never fabricated zeros or non-finite JSON. Errors use the existing `{ error: { code, message, fields? } }` envelope, are `private, no-store`, and never expose ClickHouse hosts, bodies, credentials, or SQL. The Grafana proxy origin is compiled from an administrator-supplied HTTPS origin at plugin build time; datasource editors cannot mutate it and therefore cannot redirect the encrypted `secureJsonData` query key. HTTP origins and origins containing credentials, paths, queries, or fragments are rejected by the build.

`GET /api/query/v1/metadata` is the authenticated discovery companion for visual clients. Without `definitionId` it returns the live definition catalog with current value type, stored granularity, declared labels, and available versions; with `definitionId` it retains the full version-resolution response. It never returns extraction expressions, samples, credentials, or aggregate values.

The Grafana query editor is a visual builder rather than a serialization form, laid out as compact inline rows in the manner of the Prometheus and InfluxDB editors. A user chooses a definition by name, a live version, a compatible rollup, each function's own arguments, and label filters through dropdowns, toggles, and removable rows. The editor contains no UUID, comma-separated-list, JSON, or free-number entry fields; a query is always readable as a one-line expression rendered beneath the controls.

**Every dropdown is Grafana's own `Combobox`, not a native `select`.** Grafana shares `@grafana/ui` with plugins through its SystemJS import map, so the component costs the bundle nothing while supplying type-ahead filtering, a virtualized menu, descriptions under each option, keyboard navigation, and host theming — a native `select` supplies none of that, and a bundled `react-select` would duplicate Grafana's own (`@grafana/ui`'s `Select` wraps `react-select`, is deprecated in favour of `Combobox`, and pulls a second Emotion instance). The plugin therefore externalizes `@grafana/ui` alongside `react`, `@grafana/data`, and `@grafana/runtime`, and its `grafanaDependency` floor is the Grafana version whose `Combobox` API it targets. A `Combobox` carries no `aria-label`, only an `id`, so every dropdown is labelled by a real element: a titled control by an inline field label, a bare picker (`+ function`, `+ value`) by a screen-reader-only one. A picker that holds no value is remounted whenever the selection changes, because a `Combobox` flushes its pick into its own input when the menu closes and would otherwise keep reading as what it just added and filter its next menu with that stale text.

A target selects **zero or more** aggregation functions, not one, so `sum`, `max`, and `p99` can share a panel. The picker that adds them is pinned beside the row label, offers only the unselected ones, and the selection sits on its own row beneath it, flowing left to right — so neither the picker nor an existing chip moves as the selection grows. `BayouQuery.aggregations` holds them in menu order and string metrics offer only `approx_distinct`. **A selection may be emptied.** Choosing a metric seeds a default function (`sum`, or `approx_distinct` for a string metric), but every chip is removable, including the last: removing it leaves the target charting nothing until a function is applied, which the editor says in place rather than refusing the click. `targetAggregations` therefore returns exactly what is selected and never substitutes a `sum`, and a target with an empty selection issues no requests at all. A version change keeps whatever functions the new version's value type still supports and resurrects nothing, so an emptied selection stays emptied. Each option glosses what its function computes on its own second line, the way the metric dropdown reads — and that gloss survives only because the picker carries a **fixed** width. `useComboboxFloat` sizes the menu to the greater of the measured longest option *label* and the input's own `offsetWidth`, never measuring a description, while `getComboboxStyles` ellipsizes each description on one line: labels as short as `sum()` buy no room, so under `width: "auto"` the menu collapsed to 128px and cut "Mean of the bucket's values" to "Mean of the buc…". The input width is therefore the only lever; width 30 (240px, leaving 216px of text) is what these glosses are written to fit. The frozen Query API still accepts exactly one aggregation per request, so a target fans out into one request per selected function and merges the frames; the function leads each frame's pinned `displayName` (`sum v3 region=us`, `p99 v3 region=us`), because without an explicit display name Grafana composes frame name, field name, and labels into `sum v3 region=us sum us`. Charting `n` functions therefore costs `n` bounded requests rather than a wider response envelope, which keeps the read contract, its validation, and its per-request budget unchanged.

**Each function owns its own arguments, including grouping.** A chip is that function's expression *and* its editor: clicking the label opens a popover authoring exactly that function's arguments, so one panel charts a global `avg()` beside `max(region)` and `percentiles(0.5, 0.99; platform)`. There is therefore no target-wide group-by control — grouping is a property of a charted function, which is what the fan-out already makes it: `BayouFunction` is `BayouAggregation & { groupBy? }`, and `buildApiRequest` lifts that projection into the request's `groupBy` so the wire aggregation stays exactly what the frozen API accepts. Parentheses always hold what editing adds: grouping labels for a scalar (`max(region, platform)`), percentiles for `percentiles`, and both separated the way parameters follow arguments in `f(x; θ)` when a percentile function is also grouped. Keys are stored in declared-label order rather than click order so legends stay stable, absent rather than empty so an ungrouped function stays minimal JSON, and a version change drops the keys the new version no longer declares. At least one percentile always stays selected.

**Metric discovery has two paths, because a dropdown menu cannot be a reading surface.** The metric dropdown is the fast path: it filters on name as the user types and virtualizes its menu, which matters over a catalog of hundreds of definitions. But a `Combobox` menu is only as wide as its longest option *label*, and each option's description is one `text-overflow: ellipsis` line, so a prose description is unreadable there — measured against the real component, not assumed. The option's description therefore leads with the definition's **shape** (`v3 · numeric · 1m · region platform`), which is short, fixed, and what actually tells two similarly named definitions apart, and trails the prose, which is allowed to ellipsize. The reading path is a Grafana `Drawer` (50vw, at least 568px) opened by a search button beside the dropdown: it searches name *and* description, and gives each definition a name line, a full wrapped description line, and a shape line. Its rows are not virtualized, so the list renders at most 200 matches and says how many it withheld — searching is what a large catalog is for. Filter values are discovered from bounded aggregate results in the panel time range, and discovery is driven by the filter rows themselves — a row restored from a saved dashboard arrives with its values already loaded rather than waiting for a focus event on a control that is disabled until they exist. Each row is a set: chosen values are removable chips and a picker offers only the discovered values not yet chosen, so `in`/`not in` read directly as the request's value set. A row exists before any value is chosen; an empty set is an unfinished row that is excluded from the request and reported as ignored, because the API rejects it and sending one would blank the panel. The editor deliberately omits `not_like`, because its values come from discovery and a discovered literal containing `%` or `_` would silently widen into a wildcard; pattern filters remain available through the Query API and the control-plane console. A metric that declares no labels disables the filter control rather than hiding it, and says so in place of grouping keys inside a function's popover.


<!-- Open: retention — the metrics table carries no TTL yet. -->

**Measured Phase 6 query-key experiment (not an endpoint capacity claim):** keep grouping directly by the dynamically projected `Map`. The corrected production-shaped benchmark scanned 28.8 million migrated `metrics` rows (10,000 full series, eight labels, 256 projected `platform`/`region` series) and rolled 30-second states into 5-minute buckets. Its hash candidate sorts projected keys by UTF-8 bytes and hashes the same little-endian length-prefixed encoding as `bayou_core::LabelSet`; fixture and SQL hashes are independently cross-checked against that Rust implementation before timing. At 24 hours, direct Map grouping completed in a 2.419s median with 13.393s of server CPU and 101 MiB peak memory; canonical hashing and retaining labels with `any(projected)` took 3.597s, 21.938s CPU, and 127 MiB. The hash path was 1.474× slower by paired median and had a worse p95. Exact ordered results, merged totals, group counts, and identical scan accounting passed. Dynamic projection is required in either design, and adding a query-local collision domain bought negative performance, so the Query API will use exact `GROUP BY projected_map`. Neither path approached the 30-second/2-GiB experimental envelope for that one-day, one-part, no-filter, no-concurrency fixture, so the result selects exact Map grouping but does not establish the 31-day endpoint SLO or conclusively rule out future rollups. The representative endpoint workload is frozen as follows: 1,000 full-label series per metric version, three compatible versions, 24 hours of 30-second buckets, and 24 retained hourly parts per version (8.64 million physical rows total). Full projection reaches the accepted 1,000-series boundary; history projects to at most 768 series across versions. Four concurrent authenticated clients run five measured samples of base scan, the 1,000-series full projection, 5-minute rollup, positive equality, missing-aware negative filter, p50/p99/p999, and all-version history after exact-result validation and one warmup. Every request must succeed; wall-clock p95 and worst case must remain below 10 seconds, and ClickHouse query-log peak memory must remain at or below 256 MiB. Evidence records p50/p95/worst, failures, rows/bytes read, peak memory, concurrency, workload identity, and server version as JSON under `target/benchmark-results/`. The operator-run benchmark is not a CI gate. A rollup candidate is evaluated only if this base-table workload misses either production budget. The earlier native-`Map` hash run is retained only as rejected-candidate evidence.

## Schema Lifecycle

Owned entirely by the frontend. **The engine never issues DDL** — it is on the hot path, runs N replicas, and must stay stateless; having it mutate schema would mean N nodes racing to alter the same table. The frontend is the single writer of both metadata and schema.

There are two distinct schema surfaces with different lifecycles:

| Surface | Changes when | Driven by |
| --- | --- | --- |
| **Postgres** (definitions, descriptors, config) | We ship code | Migrations at deploy |
| **ClickHouse** (metrics, samples) | We ship code — *not* when a user creates a metric | Migrations at deploy |

### Static Schema, Not Per-Metric DDL

The important decision: **creating a metric definition must not create a ClickHouse table or column.** One wide, generic table holds every metric, keyed by `metric_id`, with a fixed set of aggregate-state columns.

The alternative — DDL per definition — fails at this scale for several reasons at once: thousands of tables or columns, a schema-change round trip in the user's save path, DDL replication lag before the engine can write, and a migration burden every time the shape changes. With a static schema, authoring a metric is a plain `INSERT` into Postgres and nothing else. The engine picks it up on its next poll and starts writing rows that the existing table already accommodates.

Concretely, one row per `(metric_id, bucket, label set)` with both the numeric aggregate-state columns and the string ones present; a definition writes whichever its value type calls for and leaves the rest empty. Sparse columns cost effectively nothing in ClickHouse.

Labels live in a `Map` on that row — see [Required Query Shapes](#required-query-shapes) for why that representation is the one that satisfies partial rollup.

### Definition Lifecycle

**Create.** Validated in the UI (Zen intellisense + preview against samples), written to Postgres, version bumped. Live within one engine poll interval. No schema change.

**Update — non-breaking.** Filter tweaks, description and display-name edits, retiming a poll. Applied in place; the series continues uninterrupted.

**Update — breaking.** Changing the value type, the extracted path, the ordered label declarations, or the timestamp source/path/encoding makes new data incomparable to old under the same `metric_id`. These **mint a new metric version UUID** rather than mutating in place, so history stays coherent and the UI can render a version boundary on the chart instead of a silent discontinuity. Changing only timestamp parse-failure policy is non-breaking. The stable logical definition UUID remains unchanged.

**Label declarations.** A definition stores an ordered list of output name plus static source path. Output names must be unique within a definition. Extraction reads scalar values directly from Zen `Variable`: strings and booleans render as their ordinary textual values, and numbers use one canonical decimal rendering fixed by golden tests. Missing, null, object, array, or otherwise unsupported values reject only that definition's output. `LabelSet::canonical_bytes` and the existing 128-bit hash algorithm remain unchanged.

Granularity changes are a special case worth calling out, because they are asymmetric:

- **Coarsening** (5s → 60s) is safe. Old finer-grained rows roll up into the new buckets at query time; the series stays continuous.
- **Refining** (60s → 5s) is not. Historical buckets cannot be subdivided after the fact — that detail was discarded at write time. The series can only be fine-grained from the change forward.

**Phase 4 decision:** refinement is breaking and mints a new metric version UUID. Coarsening retains the current metric UUID. This keeps historical coarse rows from being presented as if they had detail that was discarded at ingest.

**Disable.** Engine stops extracting; historical data untouched. Reversible.

**Delete.** Soft-delete by default. Removing a definition should stop collection without destroying the history that was already collected — those are separate user intents, and conflating them makes deletion unnecessarily destructive. Phase 4 has no restore or history-purge operation: versions, descriptor associations, and ClickHouse rows remain intact while normal lists and snapshots omit the definition.

**Orphaned data stays orphaned.** Deleting a definition leaves its ClickHouse rows in place; nothing chases them down. Simple and non-destructive, at the cost of rows nobody can reach through the UI. Acceptable now — revisit if orphaned volume becomes material.

**Phase 4 descriptor lifecycle:** deletion remains blocked and no descriptor `DELETE` API is exposed. The control plane lists associated definitions and guides the user to reassign or disable them instead of cascading configuration loss.

## Event Model

**Accepted and shipped since Phase 1.**

There is deliberately **no envelope and no required fields inside an event**. An event must be a JSON object, but its keys and values are otherwise unrestricted; meaning is assigned later by descriptors and definitions, not by an ingest-time schema. This is the [unopinionated-about-incoming-data goal](#goals) taken literally — adding a mandatory `timestamp` or `source` field would quietly make BayouDB opinionated after all.

A request body is a **JSON array of events**, since producers are advised to batch:

```json
[
  { "eventName": "foo", "appName": "someApp", "duration_ms": 42 },
  { "eventName": "bar", "appName": "someApp", "duration_ms": 17 }
]
```

A bare object is accepted as a single-event batch, so trivial producers stay trivial.

### Partial Failure

The request body is parsed once as JSON. If parsing fails, or the top level is neither an object nor an array, reject the whole request with `400` because element boundaries cannot be recovered reliably. A bare object becomes a one-event batch.

**That single parse establishes element boundaries and nothing more. Each element is then converted individually**, and a per-element conversion failure rejects that element alone. This is a constraint on the implementation, not an incidental detail of one: deserializing the batch as a single `Vec<Variable>` — or any whole-array typed deserialization — is **incompatible with the partial-failure contract**, because one unrepresentable number anywhere in the array fails the whole body and takes every valid event in it along. Batching the conversion looks like an obvious optimization, which is exactly why it is written down here as a thing not to do.

**Invalid individual elements are filtered, not fatal to an otherwise parseable array.** An array element is invalid when it is not a JSON object, or when it cannot be deserialized into the `Variable` Zen evaluates against. Later phases may add per-event validation that is knowable before writing, such as a definition's explicit reject-on-bad-timestamp policy. Valid events are written; rejected elements are reported by their original array index and a stable reason code.

```json
{ "accepted": 998, "rejected": [{ "index": 41, "code": "event_must_be_object" }] }
```

Two stable reason codes are defined. `event_must_be_object` applies from the first `/ingest` handler. `numeric_out_of_range` arrives with `Variable` conversion, and covers a number the conversion cannot represent in **either** direction: magnitudes above `rust_decimal::Decimal`'s ceiling, and magnitudes too small for it to hold — see [Metric Definitions](#metric-definitions). One code for both, deliberately: underflow is as much out of range as overflow, and splitting them would tell a producer nothing it could act on differently.

The second code is an extension of these semantics rather than a change to them: the element is reported by index, counted in the rejected-events counter, and the rest of the batch is written normally. One unrepresentable number never fails a batch.

**Built in Phase 2.** The engine parses the top-level object or array into raw per-element JSON slices, then converts each object independently into Zen `Variable`. A number outside `rust_decimal::Decimal` is therefore reported as `numeric_out_of_range` for only that element; it does not reject the rest of the batch. Extraction traverses typed `Variable` values directly and never serde-round-trips them.

The reasoning matters more than the shape. All-or-nothing batching interacts badly with two decisions already made — [at-least-once with accepted duplicates](#delivery-semantics), and producers batching heavily. One invalid element in a batch of 1,000 should not force a retry of the 999 valid events. Partial acceptance keeps a producer bug from amplifying into metric corruption.

The tradeoff is that producers must read the response body to notice partial failure, and many will not. Mitigated by exposing a rejected-event counter in [Observability](#observability) so the operator sees it even when the producer ignores it.

**Write failures are write-group-scoped, not request-atomic.** After validation, the engine creates single-partition, single-block groups and acknowledges each independently. If a later group fails after an earlier group committed, the response reports both states; it never claims the full request rolled back. This is distinct from validation rejection and remains compatible with the accepted-duplicates delivery model described above. Note that group scoping describes how outcomes are *reported*, not that groups fail independently — see [Delivery Semantics](#delivery-semantics).

**Batches are capped at 10,000 events per request**, against a 16 MiB body limit. Both are enforced, and exceeding either is a rejection — `413` with the reason code `batch_too_large` — rather than a truncation. Silently dropping the tail of an oversized batch would be worse than refusing it outright, since the producer would have no way to learn which events it lost.

## Data Descriptors

A descriptor declares which values in a JSON payload act as an *index* or *identity* for that event. Less frequently used than metric definitions, but the thing that makes them efficient.

Given an event like:

```json
{ "eventName": "foo", "appName": "someApp", ... }
```

a descriptor would likely be `eventName` + `appName`, or even just `eventName`. When those fields are present, we use them to identify the event so we can be highly selective about which metric definitions get scheduled for extraction.

**Descriptor contract.** A descriptor has a stable UUID and a non-empty ordered conjunction of selectors. Each selector names a static event path and comes in one of two modes:

- **Match** — the path must hold one exact expected scalar: string, number, boolean, or null. This is an identity constraint (`eventName == "checkout"`).
- **Key** — the path must merely be *present with a scalar value*, whatever that value is. This is an index declaration (`index by eventName`). On the wire and in JSONB a key selector is a selector with **no `expected` field at all**; `{"type":"null"}` remains a match on exact JSON `null` and is not the same thing.

A descriptor may be all match selectors, all key selectors, or a mix; the example above — index by `eventName` and `appName` — is two key selectors and no match selectors. Every selector must be satisfied for the descriptor to resolve. An event may resolve zero, one, or several descriptors.

Key selectors are what make the [event catalog](#event-sampling) work: the tuple of values found at a descriptor's key paths *is* the identity of a concrete instance of that event, and the catalog holds one retained payload per distinct tuple. A descriptor with no key selectors has exactly one such tuple — the empty one — and therefore exactly one catalog entry, which is correct: it pins every field it cares about, so every event it matches looks the same in the dimensions it declared.

Scalar types are tagged on the wire and never coerced (`1`, `"1"`, and `true` are distinct). Numeric expected values use a canonical decimal string in control-plane input, Postgres JSONB, and snapshots; JavaScript `number` is not accepted. The canonical form has no exponent, leading `+`, redundant leading zero, trailing fractional zero, or negative zero; its scale is at most 28 and its unscaled magnitude must fit `rust_decimal::Decimal`'s 96-bit mantissa. This preserves values beyond JavaScript's safe-integer range and guarantees every committed selector can be installed by the engine.

Definitions and descriptors have a many-to-many association using the stable logical `metric_definitions.id`. Definition saves replace associations atomically in the same snapshot transaction as the definition mutation. Enabled definitions require at least one active descriptor; an unassigned definition may exist only as a disabled draft. Legacy unassigned enabled rows remain readable but are surfaced as prominently unscheduled. An unassigned definition is not evaluated in snapshot schema v2; there is no implicit evaluate-all fallback. Candidate fan-out deduplicates by logical definition ID, never by the version UUID written as `metric_id`.

#### Index Bindings

**An association carries an optional index binding, and this is what makes one descriptor enough.**

A descriptor with key selectors is an *index declaration*, not a filter: `index by eventName` resolves for every event carrying a scalar `eventName`, whatever its value. So a bare `(definition, descriptor)` association means "evaluate this definition for every event on that index" — which is correct for a descriptor that pins its fields with match selectors, and useless for one that keys them. Under the intended shape of the product, where a deployment has *very few* descriptors and often exactly one, every definition on the single `eventName` index would be a candidate for every event. Selectivity would collapse to a full scan and the `filter_expression` would be doing the discriminating work, per definition, per event. That is the O(N) the descriptor exists to avoid.

An **index binding** closes that. Alongside the descriptor ID, an association may declare, for a subset of that descriptor's key paths, the exact scalar values this definition applies to:

```
definition "login latency"  ->  descriptor "by eventName"  binding { eventName in ["login", "logout"] }
```

Semantics:

- **Absent binding means every value on that index** — the pre-binding behaviour, and the right default for an all-match descriptor, which has no key paths to bind.
- **A bound path must be a key selector of that descriptor.** Binding a match selector is rejected: its value is already pinned, so a binding could only agree redundantly or contradict and silently schedule nothing.
- **Values are tagged scalars under the same rules as match selectors** — no coercion, canonical decimal strings for numbers. `"1"` and `1` are different bindings.
- **Unbound key paths of the same descriptor stay wildcards.** A descriptor keyed by `eventName` and `appName` may carry a definition bound on `eventName` alone.
- **A binding is not a filter, and does not replace one.** It selects *which events reach the definition at all*, by index lookup, before any expression runs. `filter_expression` remains for conditions over the payload's content (`payload.amount > 100`) that no index can answer.
- **Editing a binding is non-breaking.** It changes which events feed the metric, not the meaning, type, or label shape of what is extracted — the same reasoning that makes a filter edit non-breaking. It does not mint a new metric version.

**Bindings are resolved by hash lookup, not by comparison.** The engine reuses the frozen sample-key construction (see [Event Sampling](#event-sampling)): the values at an ordered path subset encode to length-prefixed `(path, type tag, canonical value text)` triples and hash to a `u128`. At index build time each association expands its binding's cross product into one hash per accepted combination; at event time the engine computes one hash per distinct bound path subset per matched descriptor and does a map lookup. The cross product is capped at **1,024 combinations per association** so a binding cannot make index construction unbounded.

That the binding and the [event catalog](#event-sampling) share one hash construction is the point rather than a convenience: the catalog's key values are exactly the menu a binding is chosen from, so the values an operator clicks are values the system has provably observed, and the hash they produce is the hash the engine will compute on the next matching event.

Selectors and associations are authored through the Postgres control plane. Descriptor deletion remains restricted while associations exist; deciding a user-facing delete/cascade policy belongs to Phase 4.

A descriptor also carries its **sampling settings** — whether raw payloads are retained for authoring, and for how long (see [Event Sampling](#event-sampling)). Those fields arrive in Phase 5 and are not part of the Phase 3 schema.

Timestamp behavior is deliberately **not descriptor context**. A metric definition owns exactly one timestamp source and parse-failure policy, so the same definition behaves identically no matter which matching descriptor schedules it. Descriptors remain reusable indexing identities rather than hidden execution-policy containers.

## Event Sampling

To make the authoring preview work against *real* payloads, the engine trickles a small sample of raw events into ClickHouse. We explicitly do **not** store every event — that would defeat the point of the system. What is stored is not a time series of samples but an **event catalog**: for each distinct event identity the system can see, one recent real payload.

**The unit of sampling is a key combination, not a descriptor and not a percentage of traffic.** A global sample rate is the wrong instrument — it drowns in samples from hot traffic while the rare shape a user most needs an example of may never get captured. Keying by descriptor alone is nearly as wrong: a descriptor that indexes by `eventName` matches many *different* events, and a time-ordered trickle of its payloads shows whichever ones happened to arrive, not one of each. So the sample scope is:

- **Descriptor scope** — the tuple of values found at that descriptor's [key selectors](#data-descriptors), in declared order. `eventName=checkout, appName=web` and `eventName=refund, appName=web` are separate entries with separate quotas. A descriptor with no key selectors has exactly one entry.
- **Unmatched scope** — the event's **shape**: its top-level field names each paired with its JSON type, sorted. Before a descriptor exists there is no declared key to group by, and shape is the honest substitute — it is exactly the granularity at which “we are blind to this kind of traffic” is true.

Each replica keeps **at most one sample per key combination per five-minute interval** for descriptor scopes, and one per shape per minute for the unmatched scope. The consequence is the important part:

> Storage scales with **observed key-combination cardinality × active engine replicas** — bounded, and bounded by a quantity the operator declared — not with **event volume**, which is unbounded.

**Combination cardinality is capped per descriptor, in the engine.** Keying on a high-cardinality field (`userId`) would otherwise turn the catalog into an event store. Each replica admits at most **512 distinct combinations per descriptor**; beyond that, samples are skipped and counted (`bayou.samples.key_cardinality_skips`), and the control plane surfaces the cap on the descriptor so the fix — key on a coarser field — is visible rather than mysterious. The cap is per replica and per descriptor, so the fleet bound is `512 × descriptors × replicas` rows of at most 1 MiB each.

Rough footprint at 1,000 descriptors averaging 20 live combinations each, ~1 KB/event: **about 20 MB of live catalog per replica**, because the catalog holds one row per combination rather than one row per interval. Fleet estimates multiply by the maximum active replica count and allow up to one extra sample per combination after each replica restart.

**Engine-side mechanism.** Each replica has a small shared in-memory limiter keyed by `(descriptor UUID, key hash)`; if the interval has elapsed, it atomically reserves the scope before writing the raw payload alongside the normal metric write. This is O(1) per admitted sample, sized by live combination count, process-local, and safe across concurrent requests. Losing it on restart permits one early sample for each combination on that replica; the fleet-level bound and capacity estimate include that burst so the stateless property remains honest. A failed sample write conditionally releases its own reservation so a later request may retry without allowing concurrent oversampling. Removed descriptors are pruned lazily.

Sampling reuses the descriptor-resolution result that schedules definitions; the engine must not resolve descriptors a second time. It does read each sampling-enabled matched descriptor's key paths out of the event to build the key tuple — a bounded number of direct path lookups (key selectors × sampling-enabled matched descriptors), paid only for descriptors an operator explicitly opted into retention for, and never by the general extraction path. An event matching several sampling-enabled descriptors is independently eligible for each. An accepted event matching none is eligible only for unmatched sampling. Rejected elements are never sampled.

**The key hash and its encoding are frozen, for the same reason `label_hash` is.** The catalog's identity column is `key_hash UInt128`: SipHash-2-4 (128-bit *reference* construction, all-zero 16-byte key, digest read little-endian) over a length-prefixed encoding of `(path, type tag, canonical value text)` triples in the descriptor's declared selector order — the same construction as `LabelSet::label_hash`, for the same injectivity reason, and length-prefixed so no delimiter exists to forge. Values render as JSON scalars (`"checkout"`, `42.5`, `true`, `null`), so a string `"1"` and a number `1` are distinct entries rather than one plausible-looking merged one. Changing this encoding does not corrupt metrics — it forks the catalog, which self-heals within one TTL. That makes it less dangerous than `label_hash`, not safe to change casually.

The sample payload is the original per-element JSON text retained from the `RawValue` boundary, never a serialization of Zen `Variable`. This preserves decimal and lexical representation and avoids the known `Variable` serde truncation trap. Events larger than **1 MiB** are not sample-eligible: metric extraction continues, the skip is instrumented, and no partial/truncated payload is retained.

**Sample writes are best-effort and independently acknowledged from metric writes.** After the metric acknowledgement, planned samples and their quota reservations transfer to a bounded background worker; the producer response never waits for sample storage. The worker conditionally releases reservations and emits failure telemetry when ClickHouse rejects a write. A full or unavailable queue releases reservations immediately and is reported as a sample-write failure. Metrics and samples are separate ClickHouse writes and cannot commit atomically; delaying or failing ingestion after a metric commit would encourage a retry that duplicates metrics. Raw payloads never appear in logs, telemetry attributes, or client errors.

**Storage.** A separate ClickHouse table from the metrics — different schema, retention, and access pattern:

```sql
CREATE TABLE event_key_samples (
  sample_scope_kind Enum8('descriptor' = 1, 'unmatched' = 2),
  sample_scope_id   UUID,
  key_hash          UInt128,
  key_values        Map(String, String),
  sampled_at        DateTime64(3, 'UTC'),
  sample_id         UUID,
  payload           String,
  expires_at        DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(sampled_at)
PARTITION BY sample_scope_kind
ORDER BY (sample_scope_kind, sample_scope_id, key_hash)
TTL expires_at DELETE
```

`ReplacingMergeTree(sampled_at)` is what makes the catalog a catalog: a newer sample for the same `(kind, scope, key_hash)` replaces the older one at merge time, so row count is live-combination cardinality rather than cardinality × time. Two consequences follow, and both are load-bearing:

- **Partitioning is by scope kind, not by month.** Replacement is per-partition, so partitioning by `sampled_at` would retain one row per combination *per month* and quietly break the invariant. No monthly-drop retention story is lost, because row-level `TTL expires_at` is the retention mechanism (see [Retention & Opt-In](#retention--opt-in)).
- **Reads never assume a merge has happened.** Every catalog query resolves duplicates explicitly with `argMax(…, sampled_at)` grouped by `key_hash` — never a bare `SELECT`, and never `FINAL`. A duplicate row is a temporary and correct state.

`key_values` holds the JSON-encoded scalar for each key path (descriptor scope) or the JSON-encoded type name for each top-level field (unmatched scope). It is what lets the control plane offer “these are the key fields, these are their observed values, pick the combination you want” without reading a single payload.

Server-side reads have two shapes, both authorized, parameterized, and `private, no-store`:

- **Catalog** — the combinations for one scope, newest-seen first, with `key_values`, last-seen and expiry timestamps, and payload size, but **no payloads**. Default 50 entries, at most 200. Cheap enough to drive a live picker, and it doubles as the facet source: distinct key paths and their observed values are derived from the same result.
- **Payload** — exactly one combination's newest retained payload, base64 so JSON escaping has bounded expansion, under the same **2 MiB fully serialized response** bound. A payload that cannot fit is reported explicitly rather than truncated.

Cursor pagination over a mutable, dedup-on-merge table would be a lie, so the catalog endpoint does not offer one: it returns a bounded newest-first window and states its cap. ClickHouse credentials and payloads remain server-only except for the authorized response.

### Sampling Unmatched Events

Descriptor-keyed sampling has a bootstrapping gap: it can only show you events for descriptors that **already exist**. But defining a *new* descriptor is exactly the case where you have no descriptor to key on yet.

Optionally sample a hard-capped trickle of events that resolved to **zero** descriptors. That set is precisely "traffic BayouDB is currently blind to," which makes it useful for two things at once: authoring new descriptors, and as an operational signal that something is arriving unclaimed.

Unmatched sampling has its own deployment-level configuration in Postgres: `enabled`, `ttl_hours`, and a stable `sample_scope_id`. It is **off by default**, separate from descriptor sampling, and defaults to a 24-hour TTL when enabled. The configuration rides in the engine snapshot and every change bumps `snapshot_version`. Each engine replica captures at most **one unmatched sample per distinct shape per minute**, independently of descriptor limiters, and admits at most **512 distinct shapes**, so the documented fleet bound multiplies by active replicas just like descriptor sampling.

Shape keying is what makes the unmatched scope useful rather than merely present: instead of “the last 20 events nobody claimed”, the operator sees “the 6 kinds of event nobody has claimed”, each with a real payload and its field names and types already extracted into `key_values`. That is the exact input the descriptor wizard consumes — pick a shape, mark fields as key or match, and the descriptor exists.

The engine emits an unmatched-event counter for every accepted event resolving to zero descriptors, not only for the capped subset retained in the catalog. The control plane surfaces unmatched configuration and the authorized shape catalog, but does **not** label catalog size as unmatched-event rate. A fleet-wide rate requires a telemetry backend and query contract; the UI rate is deferred until that backend is selected under [Observability](#observability).

### Retention & Opt-In

Sampling is the only thing in BayouDB that writes raw payloads down — the aggregation path persists extracted values and nothing else. Because the system is deliberately unopinionated about incoming data, we cannot know what those payloads contain: emails, tokens, user identifiers, whatever a producer included. Retention is therefore an explicit decision on the relevant sample scope, never an implicit side effect of receiving traffic.

**Sampling is opt-in per descriptor, off by default, with a user-configurable TTL defaulting to 7 days.** Descriptor and unmatched TTLs are whole hours in the inclusive range **1–720** (30 days).

Both settings live on the descriptor in Postgres and ride along with the engine snapshot.

**Unmatched sampling is independently opt-in at deployment scope, off by default, with its own TTL and stable storage identity.** Sample operations use explicit capabilities rather than inheriting broad authoring access: `descriptor_samples:read`, `unmatched_samples:read`, and `sampling:write`. The deployment administrator receives all three in v1. A descriptor sample route also verifies that the descriptor exists; unmatched access never follows implicitly from descriptor access.

Sampling fields are an additive extension to snapshot schema v2. Roll out engine-first: a new engine treats missing fields as disabled, an old engine ignores additive fields, and the Postgres migration bumps `snapshot_version` once so an old ETag cannot hide the new payload. Sampling configuration is read and installed atomically with descriptors, definitions, and ingestion keys; malformed TTL or scope data preserves the last-known-good snapshot.

ClickHouse can drive row expiry from a **column expression** rather than a fixed interval. The engine computes `expires_at` from the authorized scope's configured retention when it writes each row:

```sql
TTL expires_at
```

Also decided:

- **Access control** — descriptor and unmatched reads require their explicit sample capabilities and a valid scope; sampling mutations require `sampling:write`.
- **No field-level redaction.** Tempting, but self-defeating: the entire value of a sample is seeing fields the user has *not* yet written a rule for.

Three behaviors of row-driven TTL follow from expiry being baked into each row:

- **Changing a scope's TTL affects only rows written afterward.** Existing catalog entries keep their original `expires_at` until the next sample for the same combination replaces them, at which point the new row's TTL applies. A combination that has stopped arriving therefore ages out on the TTL it was written under.
- **Disabling sampling stops future writes; it does not purge retained rows.** The UI states this before confirmation and continues to show authorized retained samples until they expire. Phase 5 adds no purge operation; immediate erasure is a distinct future capability.
- **TTL expiry happens during merges, so `expires_at` marks eligibility, not an exact deletion deadline.** Phase 5's operational objective is removal within 24 hours after `expires_at`, measured by a bounded health query and alerted. Keep row-level TTL deletion enabled and tune `merge_with_ttl_timeout`; do **not** enable `ttl_only_drop_parts` while a part can mix scopes or expiry times. CI asserts the TTL expression and stored expiry, not wall-clock deletion. A compliance-grade deadline still requires an explicit purge path and independently verified SLA.

## Metric Definitions

A metric definition is simple but powerful. In plain terms:

> For events from this descriptor, matching these values, extract a VALUE and optionally some LABELS.

Example:

> If you see `eventName` `"foo"` from `appName` `"myApp"`, extract the value at `$.some.field` and the labels `$.platform` and `$.region` as cohorts for the aggregation.

Rules are expressed and evaluated with [Zen](https://github.com/gorules/zen) — specifically its standalone expression language, the `zen-expression` crate, pinned at `0.55.1`. It is MIT-licensed on every version, as are `zen-engine` and `zen-types`, with no copyleft and no CLA to consume; the crate is actively developed rather than parked.

**Phase 4 TypeScript compatibility is provided by the pinned Node binding.** `@gorules/zen-engine@0.55.0-beta.6` is pinned alongside Rust `zen-expression@0.55.1`; the published binding exposes the standalone synchronous evaluator and structured parser failures, although it still has no standalone compile function. The control plane forces the native parser/compiler by evaluating against an empty object, accepts only the expected `vmError` caused by absent runtime values, and normalizes parser/compiler failures into section and offset diagnostics. This distinction matters: valid arithmetic over a missing value produces a runtime `vmError` and must not be reported as invalid syntax. Shared fixtures run through both the Node binding and `bayou-core`, including decimal `42.5`, filter pass/skip, and string output.

Validation and pasted-event preview run in authenticated Node route handlers, not in the browser bundle, so the production runtime is the same long-lived Node deployment already required by the control plane. The editor debounces those handlers and discards stale responses. Preview sends the original JSON text; it rejects numbers that cannot be represented exactly across JavaScript and `rust_decimal` before parsing, rather than silently previewing a rounded unsafe integer. Every definition mutation runs the same server validator before opening its snapshot transaction.

Two properties make the Rust engine a good fit, both verified against the crate rather than assumed:

- It extracts values out of deserialized JSON directly — a rule is a dotted path (`payload.amount`) evaluated against the `Variable` the body was already parsed into, and arithmetic, string operations and comprehensions come from the same construct, so a value definition maps 1:1 onto one expression. No separate traversal layer.
- Rules are **compiled ahead of time.** `Isolate::compile_standard` / `compile_unary` produce an `Expression<Kind>` holding `Arc<[Opcode]>`, evaluated through `&self` and **synchronously** — no runtime, no future. `Expression` is `Send + Sync`, confirmed under 8 threads × 10,000 concurrent evaluations against one shared `Arc`, so the whole compiled index is shared across axum request tasks without a lock. Compilation happens when the index is built or refreshed, never per event. A malformed rule fails at `compile_standard`, which puts bad-rule errors at index-build time rather than in the hot path.

**`zen-expression` only — decision graphs stay off the hot path.** `zen-engine`'s `Decision::evaluate` is `async` and its future is **`!Send`**: `Rc`-based `Variable`s are held across await points and the graph owns an `Rc<RefCell<…>>` QuickJS module loader. Axum requires `Send` futures, so a graph evaluation can neither be awaited in a handler nor `tokio::spawn`ed — it would need a `LocalSet` on a current-thread runtime, a pool of single-threaded runtimes, or `block_on` inside `spawn_blocking`. It also measured **~65× more expensive per event** (~6.3 µs of graph machinery against ~95 ns for an expression evaluation) and pulls in QuickJS, `reqwest`, `jsonschema` and cloud request-signing crates. Nothing a metric definition expresses needs a graph, so this is a constraint worth stating rather than a tradeoff to weigh per feature.

**One event, one parse.** `Variable` is reference-counted, so cloning it is a refcount bump rather than a deep copy. Parse the event once and clone it into each scheduled definition's expressions; with *k* definitions that is one parse rather than *k*.

**Value types.** Either STRING or NUMERIC.

- Numeric → ClickHouse numeric aggregations (MIN, MAX, SUM, AVG, percentile, …) as separate columns via AggregatingMergeTree.
- String → aggregations such as COUNT DISTINCT via `uniq`.

**Extracted values are read out of `Variable` as typed values, never serde-serialized.** `Variable::Number` is a `rust_decimal::Decimal`, and with default features `serde_json::to_string(&variable)` renders `42.5` as `42` — a silently dropped fractional part, which in a metrics engine is data corruption that leaves no artifact to trace back from the wrong number. Pull the `Decimal` (or the string) out directly and hand it to the ClickHouse writer; that is both the correct path and the shortest one to a column. Enable the `arbitrary_precision` feature on the Zen crates and `serde_json` as defense in depth — with it, serialization round-trips correctly — but nothing on the extraction path may depend on that.

**`Decimal` bounds what BayouDB can ingest, and failure is isolated to one array element.** `Decimal::MAX` is ~7.9 × 10²⁸; a JSON number above it fails conversion of that event element, not the whole request. Ordinary metrics data sits comfortably inside the range — nanosecond epochs, `u64::MAX`, currency — but BayouDB ingests arbitrary user JSON, so a scientific measurement, a sentinel like `1e99`, or a JS client's `Number.MAX_VALUE` reaches it in normal operation. Such an event is rejected as an individual array element with the reason code `numeric_out_of_range`; see [Partial Failure](#partial-failure). At the other end, magnitudes too small for `Decimal`'s scale round to zero under default features and error under `arbitrary_precision` — the same code covers that direction, since underflow is no less out of range than overflow. The upside of the same choice is exact decimal arithmetic with no floating-point drift, which is what billing-grade metrics want.

**Filters.** A definition may carry a boolean Zen condition. If it evaluates true, extraction proceeds; if not, the record is skipped entirely. Use `Expression<Standard>` and read `.as_bool()`: it reads naturally over the whole event and takes arbitrary boolean logic. `Expression<Unary>` returns a `bool` directly but requires the context to be an object with a `$` key holding the value under test — a decision-table convention that earns its keep only when matching one field against a list of candidate values.

**Wire format: JSON.** The contract between Postgres, the API, and the engine's index builder stays plain JSON — no schema registry, no binary encoding. Definitions are small and fetched on a 5–10s interval, so encoding efficiency is irrelevant here and legibility is worth more.

**Bounded cost per definition.** Zen rules are declarative — "extract this path," "compare this value" — not arbitrary code. That keeps evaluation time predictable and means one pathological definition cannot stall ingestion the way an embedded scripting language could. Worth preserving as a property: if a future feature wants arbitrary user code on the hot path, this guarantee is what it would be spending.

<!-- Open: label cardinality limits (see Non-Goals — deliberately unenforced for now) -->

### Granularity & Timestamps

Every incoming event needs a timestamp associated with it. Two sources:

1. **Wall clock** — when we received the event.
2. **A field selected by the metric definition** — optional, e.g. the event carries `.timestamp`.

For (2) we support multiple encodings: epoch seconds, epoch millis, ISO 8601, etc.

**Parse failure is a user-chosen strategy.** A metric definition that extracts its timestamp from a field also declares its encoding explicitly — epoch seconds, epoch milliseconds, or RFC 3339-compatible ISO 8601 with a required timezone — and what to do when that field is missing, malformed, the wrong scalar type, pre-epoch, or outside ClickHouse's `0..=u32::MAX` second range: fall back to wall clock, or reject that definition's output for the event. Encoding is never inferred from numeric magnitude. There is no universally right failure policy: wall clock keeps data flowing but silently misattributes late or replayed events, while rejecting surfaces the producer bug at the cost of dropping data. The user owns that call per definition.

Because the timestamp source and parse-failure policy live on the definition, deduplication never has to choose among descriptor policies. A definition reached through several matching descriptors executes once with its own policy. Timestamp source, field path, or encoding changes mint a new metric version; changing only the failure policy is non-breaking.

Whichever the source, the timestamp is **bucketed according to the metric definition's granularity**. Granularity stays explicitly definable, but the frontend surfaces a short list of presets, named for Louisiana water moving from fast to still:

| Preset | Bucket | Stored value | For |
| --- | --- | --- | --- |
| **Spillway** | 5 seconds | `5s` | Live dashboards, incident response |
| **Bayou** | 30 seconds | `30s` | Default operational monitoring |
| **Backwater** | 1 minute | `60s` | Trends, capacity, cost-sensitive volume |
| **Custom** | user-defined | e.g. `15s` | Anything else |

A spillway is water under pressure moving fast; a backwater barely moves at all; the bayou in between is the namesake and the default. The ordering reads correctly even to someone who has never been to Louisiana, which is the main thing a preset name has to do.

Names are display-only — the definition stores the literal duration (`5s`, `30s`, `60s`), so the engine never resolves a label and the presets can be renamed or extended without touching stored data.

The rounding happens in the engine, so the metric that arrives at ClickHouse **already carries its bucketed timestamp**. The target table never has to think about granularity.

### Scheduling & Indexing

One event may have zero or more metric definitions scheduled against it. To scale, we index definitions by descriptor **and by index binding**: resolve the event's descriptors, compute the binding hashes, then look up which definitions match.

Target complexity:

- **O(1)** to find definitions from a descriptor and a bound key combination.
- **O(k)** where *k* is the number of metric definitions matching that descriptor *and applicable to that key combination*.

This avoids scheduling definitions that have no business touching the event, saving a large number of CPU cycles.

**The binding is what keeps *k* small when the descriptor count is small.** Descriptor resolution narrows to "events on this index"; the binding narrows to "events on this index with these values". Without the second step, a deployment holding one `eventName` index has *k* = every definition, and the plan's whole selectivity claim would rest on operators creating one descriptor per event value — the opposite of the intended usage. Per matched descriptor the engine pays one hash per distinct bound path subset among that descriptor's associations, which is normally exactly one, plus one map lookup each. Definitions with no binding are held in a separate unconditional list per descriptor and cost nothing to include.

**Fan-out across descriptors is by design.** When an event resolves to several descriptors, each independently contributes its definitions — that is intended, not a bug to be suppressed with precedence rules.

**The one hard constraint: a given metric definition must be scheduled at most once per event.** A definition may be indexed under several descriptors, but all execution policy — including timestamp source and parse-failure handling — lives on the definition. Candidate collection therefore dedupes by definition ID before execution without losing behavior-bearing descriptor context. Otherwise a single event double-counts into one metric, which is the same corruption as a duplicate delivery but caused by configuration rather than retries — and far harder for a user to diagnose.

**Acceptance proof separates selectivity from deduplication, and proves both at one descriptor.** With 1,000 definitions on a *single* key-selector descriptor spread evenly over ten bound `eventName` values, the selectivity fixture proves at the engine scheduling layer that only the 100 definitions bound to the event's value produce statistics and rows. This is the fixture that matters, because it is the shape the product is designed around; a fixture using ten match-selector descriptors proves the index map works but says nothing about whether bindings narrow, and passed for both before bindings existed. A separate overlap fixture resolves two descriptors and proves a definition associated with both still executes once, and a third proves an unbound association still receives every value on its index.

## AI-Assisted Recommendations

A frontend feature that turns [samples](#event-sampling) into suggested descriptors and metric definitions. It exists because a fresh BayouDB is otherwise a blank page: the user has events flowing in and no idea what is worth extracting from them.

Two cases, which map onto the two kinds of sample we collect:

- **Descriptors, when none exist.** Drawn from *unmatched* samples — events that resolved to zero descriptors. "These payloads consistently carry `eventName` and `appName`; that pair looks like an identity." This is the cold-start case and the highest-value moment for the feature.
- **Metric definitions, for a descriptor that exists.** Drawn from that descriptor's samples. "`$.duration_ms` is numeric and varies widely — a good VALUE. `$.platform` has four distinct values across 200 samples — a good LABEL, not a value."

### Async and Precomputed, Stored in Postgres

Recommended over generating on demand, for four reasons:

- **Latency.** Model calls take seconds. Precomputed suggestions render instantly; on-demand puts a spinner in the middle of the authoring flow.
- **Cost.** One job per descriptor per interval, not one call per page view. Like sampling, spend scales with **descriptor cardinality**, not traffic or usage.
- **Suggestions need state.** A user dismissing a suggestion must be durable — re-proposing something already rejected is the fastest way to make the feature feel broken. That requires storage regardless.
- **Proactive surfacing.** Precomputed means the UI can show "3 suggestions for this descriptor" without the user asking.

Suggestions live in Postgres with a status: `suggested` → `accepted` | `dismissed`.

**Triggers.** On descriptor creation; periodically thereafter; and on **payload shape drift** — hash the set of JSON paths seen in samples, and re-run when previously unseen paths appear. Drift is the interesting one: it catches a producer adding a field that nobody thought to extract yet.

### Grounding

Two properties keep this trustworthy rather than a novelty:

- **Validate proposed paths against real samples before showing them.** Any suggested path that does not resolve in an actual stored payload is discarded programmatically. Cheap deterministic filter, removes an entire class of plausible-looking but nonexistent field suggestions.
- **Suggestions are always drafts, never auto-applied.** Accepting one opens the normal authoring UI pre-filled, where the existing Zen preview runs it against real samples and shows exactly what would be extracted before anything is saved.

That second point is the reason this composes well: the model proposes, and the **deterministic preview the user already trusts** is what verifies. A bad suggestion is visibly bad before it is ever committed, so the failure mode is a wasted click rather than a silently wrong metric.

### Provider

Use a framework that keeps the provider swappable — Vercel AI SDK or equivalent — rather than coding against one vendor's client. **Targeting OpenRouter initially**, which adds a second layer of portability across models behind one API.

The reason to care: this feature's quality depends on model capability that is still moving fast, and the cost profile differs by an order of magnitude across providers. Neither is a decision worth welding shut now.

#### Phase 7 operating contract

**Context is bounded and never silently truncated.** The server inspects at most the newest 32 eligible, non-expired samples from the preceding 24 hours, then a recommendation request uses at most 20 of them and at most 256 KiB of original UTF-8 payload text in total. Selection is deterministic within that bounded candidate corpus: newest sample for each distinct canonical shape first, then remaining samples newest-first, with `sample_id` as the tie-breaker. A payload that cannot fit whole is skipped; the model is told the selected and available counts. No excerpt is represented as a complete sample, and grounding only uses the exact samples disclosed. At least two usable samples are required.

**Canonical shape is deterministic and deliberately narrower than JSON.** Recursively collect object-only dotted paths to scalar leaves, tagging each with `null`, `boolean`, `number`, or `string`; sort the UTF-8 `path:type` entries and SHA-256 hash their length-prefixed UTF-8 encoding. Arrays and object containers are not paths. Keys containing `.` and array contents are omitted because BayouDB's static-path language cannot address them. A scalar type change therefore changes shape. A scope baseline is committed only after a successful grounded run; drift means the aggregate corpus hash differs from that committed baseline. Shape drift describes retained evidence, not all traffic.

**Provider port and limits.** Recommendation generation depends on a Bayou-owned provider interface. The initial adapter uses Vercel AI SDK with OpenRouter's OpenAI-compatible endpoint, model `openai/gpt-4.1-mini`, temperature 0, structured JSON schema output, a 30-second timeout, no hidden SDK retry, 4,096 output tokens, 20 samples/256 KiB input, two concurrent calls per worker, and deployment-level daily call and input-byte ceilings. Retryable timeout/429/5xx failures return to the durable queue for at most one provider retry, so every actual request reserves the daily call and input-byte budget independently. Each reservation commits in its own short transaction before egress; provider latency never holds the singleton usage-row lock, and a worker crash cannot roll back an already-dispatched call (a crash before dispatch may conservatively over-count, never under-count). Model and prompt versions are recorded with each proposal. Provider request IDs and payload-free outcome/cost counters may be logged; payloads, prompts, provider response bodies, credentials, and generated proposal bodies may not appear in logs, errors, or traces. `OPENROUTER_API_KEY` is server/worker-only. Requests require providers that honor OpenRouter zero-data-retention/data-collection-deny routing; a request fails closed when that routing is unavailable.

**Durable, retry-safe work.** Postgres owns a queue claimed with `FOR UPDATE SKIP LOCKED`, expiring heartbeated leases, immediate pre-egress ownership fencing, bounded attempts, exponential backoff, and terminal failure metadata without payloads. Trigger deduplication keys make descriptor-created, periodic scope/window, and shape-hash jobs idempotent. Descriptor creation enqueues in the same transaction. One separately runnable Node worker owns execution and periodic schedule insertion; a singleton schedule-row claim prevents replica-duplicate corpus scans, and request handlers and in-process timers do not execute model calls. A crashed lease is reclaimable. Re-runs can insert only a new canonical suggestion fingerprint.

**Suggestion identity and lifecycle.** A suggestion has kind (`descriptor` or `definition`), target scope, immutable versioned proposal JSON, evidence sample IDs and shape hash, provider/model/prompt versions, canonical SHA-256 fingerprint, and audit timestamps. Allowed transitions are `suggested → accepted` or `suggested → dismissed`; a Postgres trigger makes proposal/audit columns immutable and terminal states never reopen. `accepted` means the proposal was successfully persisted through the normal descriptor/definition save path, not merely viewed. Opening a suggestion as a draft has no side effect. The fingerprint is computed from the kind, target scope, and canonical semantic proposal (ignoring display prose and model ordering). A unique scope/fingerprint record makes a dismissal permanent across runs while allowing materially changed proposals.

**Grounding rules.** The model proposes structured static paths and tagged scalar values, never free-form Zen. Every proposed path must normalize under BayouDB's object-only dotted syntax and resolve with a compatible scalar type in at least two disclosed evidence samples. Descriptor selector values must match exactly, with no coercion, in at least two samples and at least 60% of the disclosed corpus; an already equivalent active descriptor suppresses the proposal. Definition value paths require numeric or string scalars in at least 60% of evidence, labels require supported scalars in at least 60%, and timestamp paths must validate their proposed encoding in at least 60%. Generated filters are not accepted in Phase 7 because arbitrary Zen cannot be deterministically grounded; suggested definitions start with no filter. Evidence may expire after creation; suggestion metadata remains, but opening shows that preview evidence is unavailable rather than pretending it was retained.

### Privacy

Sending raw sampled payloads to a model is a larger step than [retaining them](#retention--opt-in) — payloads leave the system boundary entirely.

**Phase 7 requires separate AI consent, default off.** Deployment-level unmatched AI use and per-descriptor AI use are independent settings and require `ai_settings:write`; recommendation reads and lifecycle changes require `suggestions:read` and `suggestions:write`. Enabling presents and records this disclosure: selected raw sampled payloads (which may contain credentials, personal data, or any producer field), scope identity, and no deployment secrets are sent to OpenRouter and a routed model provider for recommendation generation; disabling stops future sends but cannot retract prior third-party processing. Sampling opt-in does not imply AI consent. Provider/model retention terms and the required zero-data-retention routing are shown with the disclosure. No model call is possible unless both retained sampling and the corresponding AI setting are enabled.

### Later: Surfacing Interesting Data

Beyond authoring, the same machinery could flag things worth a human's attention: a label whose cardinality is exploding, a metric that silently stopped receiving data, a descriptor suddenly matching far more or less traffic than usual. Distinct from the suggestion engine and larger in scope — noted here so the sampling and job infrastructure is not designed in a way that precludes it.

## Performance & Benchmarking

Performance is a **primary requirement**, not a phase that comes after correctness. The aspiration is to consume, process, and write events as fast and as efficiently as the hardware permits — line speed as the deliberately unreachable target.

Which means the hot path needs **benchmark harnesses from the start**, not eventually:

- Descriptor resolution and index lookup.
- Zen evaluation, comparing AOT-compiled against interpreted to confirm the compilation step actually pays. The ceiling is low — evaluation measured ~95 ns against ~14.8 µs of deserialization, well under 1% of per-event cost — so this harness is for guarding the property, not for finding time.
- JSON deserialization into `Variable` — **measured** as the single largest per-event cost by a wide margin (~14.8 µs on a 1.5 KB nested event, >99% of the total), and roughly half of that is `Variable` construction rather than parsing. See [Engine / Core](#engine--core) for why the remedy is not a faster parser.
- Row construction and the ClickHouse write path.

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
- Extraction failures, by definition — the signal that a rule has gone stale against changing payloads. **A miss *rate* is the only signal available here.** Zen returns `Ok(Null)` for a JSON path that does not resolve rather than an error, so a misspelled path and a legitimately absent field are indistinguishable at the call site — nothing distinguishes them per event. Count a `Null` extraction as a miss and expose the rate per definition; a rule that starts missing on nearly every event is as close to "this rule is broken" as the engine can get.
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
4. Candidate definitions are deduped by ID. Timestamp and parse-failure policy live on the definition, so no behavior-bearing descriptor context is discarded.
5. Filters evaluated (Zen); non-matching records skipped.
6. Value + labels extracted (Zen); timestamp resolved and rounded to the definition's granularity.
7. Metric rows are split into single-partition, single-block write groups and written via acknowledged `async_insert`; the response distinguishes committed and retryable groups.
8. Independently eligible samples reserve their process-local quota and best-effort write the original raw element; sample outcomes never rewrite the metric acknowledgement.
9. Aggregates and authorized samples are queried through separate frontend server APIs; Grafana consumes only the aggregate query surface.

## Open Questions

Decisions made have moved into the sections they belong to; deliberate deferrals are in [Non-Goals](#non-goals). What remains genuinely open:

### Resolved for Phase 6

**Label layout cost:** measured and settled in [Static Schema](#static-schema-not-per-metric-ddl). Keep query-time `mapFilter` and group directly by the exact projected `Map`; canonical hashing was slower, used more CPU and memory, worsened p95, and would add collision semantics. Materialized views remain a later option only for a defined hot-rollup latency target, not a response to this benchmark.

### Specify before the relevant module is built

- **Index staleness ceiling** — is there a point where the engine should alarm rather than quietly run on an old index? Depends on the index-age metric.
- ~~**AI prompt/context strategy**~~ — **Resolved for Phase 7:** at most 20 whole samples, 24 hours, and 256 KiB total, selected deterministically by shape diversity then recency; oversized payloads are skipped, never truncated.

### Initially sized

**Performance targets.** The first workload-specific targets and reference evidence are recorded in [Performance & Benchmarking](#performance--benchmarking): 1,500 acknowledged events/s/node, 1,000,000 compiled definition evaluations/s/core, and POST-start→queryable p95 under 500 ms on the stated M1/Docker fixture. They are evaluation targets, not hardware-independent SLOs, and must be re-baselined before a production capacity claim.

### Knowingly shipping without

Tracked here rather than in Non-Goals because these are hazards rather than scope cuts, and should be called out in the repo:

- **Cardinality enforcement.** A label bound to `user_id` will hurt ClickHouse badly. Being unopinionated about incoming data makes this likely rather than hypothetical. We write anyway for now.
- **Duplicate-driven inflation.** At-least-once plus client retries means `SUM`/`COUNT`/`AVG` can overcount during an outage recovery.
- **Unbounded late arrival.** Events may write into arbitrarily old buckets.

## Milestones / Phasing

See [EXECUTION.md](./EXECUTION.md) — phased task breakdown, progress tracking, and which decisions each phase forces.
