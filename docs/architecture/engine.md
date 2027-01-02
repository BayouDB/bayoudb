# Engine design

See [Runtime storage connections](storage-connections.md) for connection ownership, setup, and runtime distribution.

### Engine / Core

Rust. Stateless. Owns the **ingestion and extraction path**.

**HTTP via `axum`** — hyper + tower on the same tokio runtime as the ClickHouse client, so there is one runtime and no bridging. Plain `async fn` handlers keep the hot path legible under a profiler, and the tower layer stack covers API-key auth, timeouts, concurrency limits, and body caps. Chosen for ecosystem fit rather than throughput: per-request cost here is dominated by JSON deserialization, Zen evaluation, and the ClickHouse ack, none of which the framework touches.

**gRPC via tonic.** A separate HTTP/2 listener accepts unary [Publish](../grpc.md) calls. Both listeners share body admission, snapshot authentication, the ingestion pipeline and storage. The admission guard spans body decoding, extraction and archive acknowledgement. Each call pins a single tenant snapshot. HTTP controls diagnostics and private validation. The gRPC service only accepts producer credentials. Keep TCP_NODELAY enabled for short HTTP/2 responses with trailers, as measured in the [producer benchmark](../benchmarks/grpc.md).

A single bytes field carries the original JSON, preserving the parser's decimal semantics and element boundaries. Every completed evaluation returns a typed delivery report, including partial and failed write groups. This keeps report size independent of gRPC status metadata limits. A unary RPC gives each batch a separate deadline and report while reusing the channel. The SDKs share the versioned schema and behavioral fixtures. Native queues keep Python's asyncio lifecycle and Node's Promise scheduling local to their runtimes and avoid a platform-specific binary distribution matrix. Revisit a Rust binding if profiling attributes substantial producer costs to code a binding could eliminate.

**TLS termination is an explicit deployment boundary.** The engine currently serves HTTP rather than terminating TLS itself. It binds only to loopback by default. A production non-loopback bind requires `BAYOU_TRUSTED_TLS_PROXY=true`, meaning a deployment ingress terminates TLS and reaches the engine over a private network; exposing that listener directly is unsupported because producer bearer keys would cross plaintext HTTP. The one-command demo is the sole exception: exact `BAYOU_DEMO_MODE=1` alone permits its generated demo credentials on a plaintext `0.0.0.0` listener so the stack is reachable from containers and a trusted LAN. The demo prints that exposure; the startup guard still rejects every non-loopback bind that declares neither trusted ingress nor exact demo mode.

**Deserialization stays explicit, not hidden in an extractor.** Take the body as `Bytes` and parse it directly rather than using `Json<T>`. Deserialization is the largest per-event cost by a wide margin — ~14.8 µs against ~0.1 µs for Zen evaluation, measured on a 1.5 KB nested event — and an extractor makes it neither benchmarkable in isolation nor separable from the cost it dominates.

**Parse straight into Zen's `Variable`, with `serde_json`.** Zen's evaluation entry point takes an owned `Variable` (`zen_types::variable::Variable`), not a `serde_json::Value` — an enum with reference-counted containers, compact strings, and `rust_decimal::Decimal` numbers. Bayou uses its own serde visitor to construct `Variable` directly with no intermediate DOM. Zen v2's `Deserialize` falls back through `f64` on decimal conversion failure, silently accepting underflow as zero or rounding excess precision. Our visitor accepts only exactly representable Decimal tokens, including scientific notation, and rejects the affected event as `numeric_out_of_range`. Building a `serde_json::Value` first and converting measured 11.9% slower, which is the one deserialization win actually on the table. The v2 API still accepts an owned `Variable`; cloning containers is cheap. Historical parser measurements below predate v2; current upgrade results are in [the v2 benchmark review](../benchmarks/zen-v2-2026-10-14.md).

**A faster JSON parser is not a performance lever here, and no parser swap is planned.** Deserializing the same event into `Variable`, `sonic-rs` measured **+0.2%** and `simd-json` **−1.4%** against `serde_json` — inside noise, despite `sonic-rs` being ~4× faster than `serde_json` when it parses into its own native value type. Two things cancel it out: roughly half of per-event cost is building the `Variable` tree — an `Rc` allocation per string and per container, a `Decimal` parse per number, `ahash` map inserts — and that half is parser-independent; and driving a foreign `Deserialize` impl through serde's visitor callbacks strips SIMD parsers of the tape representation they get their speed from. `simd-json` also needs an owned `&mut [u8]` that it mutates in place, plus trailing padding it will reallocate to add, so it costs a copy per event to buy nothing. This was measured, not reasoned about; it is closed, not deferred.

The remaining headroom is a different shape of change. Since ~50% of per-event cost goes to materializing `Variable` nodes for fields no rule ever reads, a path-aware `DeserializeSeed` initially looked promising. The Phase 2 investigation found it is not sound with the current rule model: Zen expressions may inspect whole objects, dynamic keys, comprehensions, and functions, so the engine cannot derive a complete static path set without constraining the expression language or adding compiler-supported dependency analysis. Pruning fields speculatively would change filter/extraction semantics. Keep full `Variable` construction for correctness; revisit only if Zen exposes authoritative dependencies or BayouDB deliberately restricts rules, and benchmark that design before adoption.

**Parallel CPU work is inside a request, not across writes.** Validate the entire document first and borrow raw element slices from the body. On large batches with little competing request work, Rayon workers convert and evaluate contiguous chunks against the same schedule and timestamp. Zen values are thread-local; merge only owned results, in input order, retaining source indices and first-seen definition order. Each chunk receives a fraction of both output budgets. If a chunk exceeds its share, discard all partial output and evaluate serially against the full request budgets. Never reject on a partition-local limit.

Keep archive and sampling side effects, telemetry and writes outside the parallel region. A sampled descriptor with key selectors needs the original Zen value, so use serial evaluation for that configuration. Exact-match descriptors use the empty key tuple. For each such descriptor, decide quota once per request at the first eligible payload. Later eligible events count as quota skips even if a concurrent write releases a slot mid-request; the next request can claim it. Oversize payloads don't consume this decision. If an unmatched event requires shape sampling, retry serially before making any reservations. Small batches and busy handlers rely on request-level concurrency instead; `RAYON_NUM_THREADS=1` disables intra-request parallelism. Backfill retains its per-record clocks and serial evaluation.

**The request body limit is 16 MiB of decoded JSON bytes**, raised deliberately from axum's 2 MB default because producers are advised to batch. It pairs with the 10,000-event cap in [Partial Failure](events.md#partial-failure); a request has to clear both.

Both authenticated ingest POST routes — `/ingest` and `/ingest/validation` — accept identity/plain JSON and `Content-Encoding: gzip`. Authentication runs before content-encoding validation and body decoding. Gzip is decoded only after authentication; an unsupported content encoding returns `415 Unsupported Media Type`, and malformed gzip rejects the whole request with `400 body_unreadable`. `MAX_BODY_BYTES` applies to the decoded JSON bytes, so compression cannot bypass the memory boundary.

- Receives producer events directly at `POST /ingest` and `bayou.ingest.v1.IngestService/Publish`; this public hot path never passes through the frontend API.
- Fetches metric definitions and descriptors from the frontend API and builds/refreshes the in-memory index.
- Resolves descriptors from an incoming event.
- Looks up candidate metric definitions via that index.
- Evaluates filters and runs extraction through [Zen](https://github.com/gorules/zen)'s standalone expression language — `zen-expression` in Rust, the TypeScript bindings in the UI. Decision graphs (`zen-engine`) stay off the hot path; see [Metric Definitions](metrics.md#metric-definitions).
- Writes extracted values and labels to ClickHouse.

#### Delivery Semantics

**At-least-once. Duplicates are accepted.** `AggregatingMergeTree` aggregates rather than replaces, so a duplicated event does inflate `SUM`/`COUNT`/`AVG` (`MIN`/`MAX`/`uniq` are naturally idempotent). We take that tradeoff knowingly rather than carrying dedup state in a stateless engine. No event ID is required of producers.

**The response is tied to the acknowledgement mode requested by the producer.** ClickHouse's `async_insert` does the batching server-side — many outstanding client writes are transparently grouped into parts — so the engine gets large-batch write efficiency without buffering in the engine.

- Missing `ack` and explicit `ack=committed` use `async_insert=1` with `wait_for_async_insert=1`. A successful group has flushed successfully, is immediately queryable, and flush errors are returned to the producer.
- Opt-in `ack=buffered` uses `async_insert=1` with `wait_for_async_insert=0`. A successful group has only been acknowledged as buffered in ClickHouse memory; it is not yet persisted or queryable. Later parse, constraint, disk, quota, or part-pressure errors cannot reach the producer. ClickHouse provides no dead-letter queue for these failures, and removing the flush wait also removes that source of producer backpressure. Producers choose this explicitly when possible loss is acceptable.
- Group extracted rows by ClickHouse partition, then chunk them below the configured single-block limits. A write group is atomic. A request spanning write groups is **not** atomic as a whole; ClickHouse may acknowledge each group independently.
- The response identifies committed, buffered, failed, and retryable write groups by group ID and partition, including the originating event indices. A caller retries only source events involved in groups that actually failed. If one source event produced outputs in both successful and failed groups, retrying it can duplicate the successful outputs; that is explicitly covered by the at-least-once contract. Idempotent retries are not promised.
- Return `200` when every submitted group reaches its requested acknowledgement point, `207 Multi-Status` when successes coexist with failed or unwritable work, and a retryable `5xx` only when no group succeeds. Non-blocking IO throughout means waiting on ClickHouse costs a task rather than a thread.
- **The write path uses ClickHouse's official Rust client** (`clickhouse-rs`) with `with_validation(false)` for positional `RowBinary` and transparent LZ4 compression over HTTP. It always applies `async_insert=1`; acknowledgement-specific `wait_for_async_insert` settings are isolated per client so concurrent requests never mutate shared settings. The `Inserter` feature is deliberately **not** used — it buffers client-side and acknowledges before ClickHouse accepts, violating the "engine buffers nothing" principle. Rows are serialized via `#[derive(Row, Serialize)]` structs whose field order matches the hand encoder's column contract; the hand encoder in `encode.rs` is retained for byte-size estimation and test-only byte-equivalence proof.
- Flush thresholds (how long ClickHouse waits to accumulate a batch) are tunable later.
- **Producers are advised to batch.** Cheaper per event on both sides.

The demo history producer distributes contiguous time ranges to Node workers.
Each worker generates and serializes events locally and reuses its TypeScript
gRPC client. The coordinator persists the attempted range before dispatch,
refills available slots independently, and advances the durable cursor only
over contiguous committed or nothing-to-write receipts. Explicit SDK flushes
seal each request. A bounded reorder window prevents one slow write from
holding an unbounded span of later results behind it.

On interruption or error the producer stops admitting work and drains the
active requests. Restart warns and skips an uncertain interval left by shutdown
to avoid double counting. Delivery errors observed before shutdown require
explicit recovery. No data requests are automatically retried.
Live traffic retains its five-second cadence. This producer choice is derived from the ClickHouse
`insert-batch-size` and `insert-async-small-batches` guidance: batch available
history, bound concurrency, and retain `wait_for_async_insert=1`.

`CLICKHOUSE_WRITE_CONCURRENCY` defaults to **192** nonempty metric-write calls
in flight per engine, using one shared semaphore across snapshot replacements.
Each call may submit several partition/lane groups concurrently, so this is not
a hard cap on individual ClickHouse HTTP requests. Body admission remains **64**
and releases its permit before the metric write waits. Increasing write concurrency
allows more acknowledgements to overlap but retains more extracted rows; tune it
against throughput, latency, CPU, and memory. The default preserves committed
acknowledgements and does not change ClickHouse's flush thresholds.

**A write group being atomic does not make write groups independent of each other** — those are different claims, and only the first is true. ClickHouse merges *concurrent* async inserts into a single server-side flush block, and which groups share a block is the server's decision and varies between runs. The distinction worth holding is where a fault occurs: a **per-entry fault**, such as a malformed entry in one group, isolates cleanly to that group; a **flush-time fault**, a failure writing the shared block, fails every group that happened to land in that block. A group can therefore fail for reasons that have nothing to do with its own contents.

None of which changes the contract above. Each group either committed or it did not, and `207 Multi-Status` reports which — accurately and per group, from the acknowledgements actually received. What it does not promise is fault isolation between groups: correlated failure is acceptable and expected, while inaccurate reporting would not be. A caller retries what the response says failed rather than reasoning about which groups ought to have been affected. This is also not tunable from the client — async-insert queue keys normalize away SQL comments and `log_comment`, so nothing the engine sends can force groups into separate blocks. Measured against a live server; there is no setting to go looking for.

**When ClickHouse is unavailable, the failure is reported to the client** so it can retry. No disk buffering, no silent drops. This closes the loop with at-least-once: retries are exactly how events survive an outage, and duplicates from those retries are the accepted cost.

Note this differs deliberately from the frontend-API-down behavior, where the engine serves a stale index and keeps ingesting. Definitions going stale degrades gracefully; metric writes vanishing does not.

**An unparseable request body is rejected as a whole with a 4xx.** Per-event rejection applies only after the body parses successfully; see [Partial Failure](events.md#partial-failure).

#### Ingestion Auth

**API keys, distributed in the engine snapshot the engine already polls.** Keys are generated in the UI, stored hashed in Postgres, and ride along with the snapshot. Revocation is idempotent: the first revoke bumps the snapshot once, while repeats report the already-revoked state without another bump. Revoked keys remain visible to humans as safe audit metadata (ID, name, prefix, and timestamps); plaintext and digests are never listed.

**Key and hash format.** An ingestion key is `byu_` followed by 32 cryptographically random bytes encoded as unpadded base64url (256 bits of entropy). The control plane shows the plaintext once, stores only its SHA-256 digest as 64 lowercase hexadecimal characters plus a short non-secret display prefix, and sends only the digest in snapshots. SHA-256 is deliberately a fast digest here, not a password KDF: these are uniformly random machine credentials with enough entropy to make an offline dictionary attack infeasible, while every ingest request must be checked on the hot path. The engine hashes the presented key locally and compares fixed-size digests in constant time. The key format and snapshot field name identify SHA-256 explicitly so a future algorithm can be introduced without silently reinterpreting existing validation material.

**The two ingestion credentials are deliberately disjoint.** Public `POST /ingest` accepts only snapshot-distributed `byu_` producer keys. `POST /ingest/validation` accepts only a distinct, deployment-provisioned bearer secret sent control-plane → engine. That secret is neither a producer key nor `BAYOU_ENGINE_SYNC_TOKEN`, whose direction is engine → control plane for snapshot polling. The validation route accepts no browser cookie or OAuth token, and neither credential authenticates to the other route.

Both routes execute the same ingestion handler after authentication and pin the same loaded snapshot. The server-only control/MCP publisher is the sole validation caller: it bounds one JSON object to 256 KiB, preflights readiness once with an empty batch, and sends the real event at most once with no automatic retry. It never exposes the deployment secret. Public `/ingest` retains its 16 MiB and 10,000-event producer contract.

This works out well against the alternatives:

- No database lookup on the hot path — the engine validates against a set it already holds in memory, so the "engine never touches Postgres" rule survives.
- No JWT infrastructure, and no token-refresh flow pushed onto machine producers, who are generally better served by a long-lived credential.
- Revocation lands within one poll interval (5–10s), which is a reasonable ceiling.
- Reuses distribution machinery that exists anyway rather than adding a second channel.

JWT remains the fallback if revocation latency ever needs to be zero — its advantage is needing no distribution at all, at the cost of genuinely awkward revocation. Revisit then, not now.

#### Definition Sync

The engine polls the frontend API for definitions and descriptors — it does **not** connect to Postgres, and the required wire contract is snapshot schema v6.

- Poll the engine-only snapshot endpoint (`GET /api/engine/snapshot`) every 5–10s, with jitter so N nodes don't wake together. Send the last global snapshot version as an ETag; return `304` only when that version is unchanged.
- Snapshot schema v6 carries an ordered `tenants` collection. Each entry owns definitions with descriptor associations, a required row source, ordered labels with required `source: "event" | "item"`, one already-resolved timestamp configuration each, descriptors with ordered typed selectors and fixed sampling retention, the stable unmatched sample scope identity, hashed ingestion API keys. The root carries a shared nullable storage connection with its revision and credentials. Producer authentication selects one tenant schedule before parsing the event body; validation uses the authenticated control-plane tenant header. Every component is read in one read-only repeatable-read Postgres transaction and explicitly ordered. A matching ETag remains a singleton version read only.
- Timestamp *defaults* live on descriptors, but they never reach the wire. The control plane resolves each definition's override-or-inherited policy into the single required `timestampSource` the snapshot already carries, and refuses to serialize a scheduled definition whose inheritance is unresolved or conflicting. The engine therefore keeps exactly one event-scoped policy per definition, with no runtime precedence or per-descriptor evaluation.
- Runtime schedules are indexed by descriptor and binding; no flat schedule or legacy snapshot compatibility path is supported. A definition is evaluated once per event, and its row source may emit zero or more rows.
- Polling disables redirects so the service credential is never forwarded to an unvalidated target, and applies finite connect/request timeouts plus a strict response-size cap. A stalled or oversized control-plane response is a failed refresh: retain last-known-good and retry on the normal jittered schedule.
- Replacement is monotonic at the atomic store boundary. Concurrent refresh attempts may compile concurrently, but an older version can never overwrite a newer installed snapshot.
- The version covers **every mutable serialized snapshot component**. Creating, editing, disabling, or deleting a definition or descriptor, adding or revoking an ingestion key, and saving storage configuration bump one global monotonic `snapshot_version` in the same Postgres transaction as the change.
- On change, fetch the **full snapshot**, rebuild and AOT-compile the index, and swap it atomically.
- Definitions are authored by humans in a UI, so seconds of propagation delay is acceptable.

Why snapshot-and-swap rather than applying incremental deltas: **deletes**. A missed create is benign — the metric starts a little late. A missed delete means the engine keeps extracting and writing a metric the user removed, indefinitely and silently. Rebuilding from a snapshot handles deletion by absence, so there is no delete event to miss. At tens-to-thousands of definitions the snapshot is small enough that this costs nothing.

If the API is unavailable, the engine keeps serving its last-known-good index and continues ingesting. Stale definitions are strictly better than dropped events.

**The snapshot endpoint has service authentication from the day it is introduced.** Each deployment provisions a separate high-entropy engine sync credential through its secret manager and configures it on both the Next.js control plane and every engine replica. Engines send it as a bearer credential over TLS; the API authenticates it before reading snapshot data. This credential is not an ingestion API key, is never included in the snapshot, and is not replaced by browser session/UI authentication. Private network placement is additional defense, not the authentication mechanism.

<!-- Open: staleness ceiling — is there a point where the engine should alarm, or refuse, rather than run on an old index? -->

**Deferred: push-based propagation.** If sub-second propagation is ever wanted, add an authenticated `GET /api/engine/snapshot/watch` stream (SSE or gRPC) using the same engine service credential, with the API using Postgres `LISTEN/NOTIFY` internally to sync its own replicas. Engines keep the polling loop as a backstop at a longer interval. Notably, `LISTEN/NOTIFY` is fire-and-forget — notifications reach only currently-connected listeners, so a restart or failover loses them permanently. That makes it a latency optimization layered on polling, never a replacement for it.
