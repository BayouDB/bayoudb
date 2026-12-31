# Event and sampling design

## Event archives

Descriptors may opt into complete matching-event retention independently of sampling.
See [creation-time backfill](backfill.md) for expiration, acknowledgement, overlap,
and replay semantics.

## Ingestion transports

HTTP `POST /ingest` and [gRPC Publish](../grpc.md) share the JSON event model, limits, sampling and write pipeline. HTTP uses request content encoding and status codes. gRPC uses message compression and typed delivery reports. Both authenticate before decoding. Each SDK can split a bulk submission across requests, so all indices below are local to one request.

## Event Model

**Current event contract.**

There is deliberately **no envelope and no required fields inside an event**. An event must be a JSON object, but its keys and values are otherwise unrestricted; meaning is assigned later by descriptors and definitions, not by an ingest-time schema. This is the [unopinionated-about-incoming-data goal](overview.md#goals) taken literally — adding a mandatory `timestamp` or `source` field would quietly make BayouDB opinionated after all.

A request body is a **JSON array of events**, since producers are advised to batch:

```json
[
  { "eventName": "foo", "appName": "someApp", "duration_ms": 42 },
  { "eventName": "bar", "appName": "someApp", "duration_ms": 17 }
]
```

A bare object is accepted as a single-event batch, so trivial producers stay trivial.

### Partial Failure

For HTTP, the request body is decoded when it has `Content-Encoding: gzip`, then parsed once as JSON. Identity/plain JSON remains supported. Malformed gzip or another body-read failure rejects the whole request with `400 body_unreadable`; a top level that is neither an object nor an array still rejects the whole request with `400` because element boundaries cannot be recovered reliably. A bare object becomes a one-event batch.

**That single parse establishes element boundaries and nothing more. Each element is then converted individually**, and a per-element conversion failure rejects that element alone. This is a constraint on the implementation, not an incidental detail of one: deserializing the batch as a single `Vec<Variable>` — or any whole-array typed deserialization — is **incompatible with the partial-failure contract**, because one unrepresentable number anywhere in the array fails the whole body and takes every valid event in it along. Batching the conversion looks like an obvious optimization, which is exactly why it is written down here as a thing not to do.

**Invalid individual elements are filtered, not fatal to an otherwise parseable array.** An array element is invalid when it is not a JSON object, or when it cannot be deserialized into the `Variable` Zen evaluates against. Later phases may add per-event validation that is knowable before writing, such as a definition's explicit reject-on-bad-timestamp policy. Valid events are written; rejected elements are reported by their original array index and a stable reason code.

```json
{ "accepted": 998, "rejected": [{ "index": 41, "code": "event_must_be_object" }] }
```

Two stable reason codes are defined. `event_must_be_object` applies from the first `/ingest` handler. `numeric_out_of_range` arrives with `Variable` conversion, and covers a number the conversion cannot represent in **either** direction: magnitudes above `rust_decimal::Decimal`'s ceiling, and magnitudes too small for it to hold — see [Metric Definitions](metrics.md#metric-definitions). One code for both, deliberately: underflow is as much out of range as overflow, and splitting them would tell a producer nothing it could act on differently.

The definition evaluator adds a second bounded partial-failure layer after event conversion. A definition evaluates its event-scoped filter once, resolves one declared event-root array when in array mode, and may emit zero or more rows. The array contains at most **1,024 object items per definition/event**; missing/null or non-array sources, over-limit sources, shared event-label/timestamp failures, and item-local failures have stable reason codes. Invalid items skip only that item when possible, so valid siblings still emit. A request is rejected at **100,000 extracted rows** with `413` before sampling or any writer call; no partial `Extracted` is accepted.

**Write failures are write-group-scoped, not request-atomic.** After validation, the engine creates single-partition, single-block groups and acknowledges each independently. If a later group fails after an earlier group committed, the response reports both states; it never claims the full request rolled back. This is distinct from validation rejection and remains compatible with the accepted-duplicates delivery model described above. Note that group scoping describes how outcomes are reported, not that groups fail independently — see [Delivery Semantics](engine.md#delivery-semantics).

**Batches are capped at 10,000 events per request, and decoded JSON bodies at 16 MiB.** Exceeding the event cap is a rejection with `413 batch_too_large`; exceeding the decoded body cap is a rejection with `413 body_too_large`. Neither limit truncates the request. Silently dropping the tail of an oversized batch would be worse than refusing it outright, since the producer would have no way to learn which events it lost.
### Opt-in single-event diagnostics

`POST /ingest?diagnostics=summary` remains an opt-in producer diagnostic mode authenticated only by a snapshot-distributed `byu_` key. `POST /ingest/validation?diagnostics=summary` runs the same ingestion and diagnostic handler but accepts only the distinct control-plane → engine validation credential. Neither route accepts the other's credential, and the engine accepts no browser cookie or MCP OAuth token.

Diagnostics preserve the ordinary response byte shape when absent. Authentication and snapshot readiness precede body extraction. The report identifies the pinned snapshot version, aggregate descriptor/candidate/filter/extraction outcomes, planned sample keys, and an optional server-validated current metric target correlated to writer row indices.

Diagnostics serialize no descriptor, definition, metric, or target IDs; no event values, credentials, expression text, or ClickHouse error text. Aggregate sample keys are capped at 64, while the selected target remains attributable if that list truncates. The ID-free target outcome distinguishes scheduling, extraction, planned rows, and committed, failed, or unwritable target rows.

The shared control/MCP publisher accepts one keyless JSON object of at most 256 KiB. It preflights the configured `POST /ingest/validation` destination once with an authenticated `[]`, then sends the real event at most once only after the required snapshot is ready. Both calls share one ten-second deadline, disable redirects and caches, and never expose the server credential. There is no automatic event retry; only a new administrator or MCP action may send again.

Public `POST /ingest` remains exclusively the direct producer path, retains its batching and acknowledgement contracts, and is covered independently from validation ingestion. Planned samples are not storage acknowledgements: the browser polls the specific planned key for a bounded interval and reports unconfirmed retention honestly.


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

Key selectors are what make the [event catalog](events.md#event-sampling) work: the tuple of values found at a descriptor's key paths *is* the identity of a concrete instance of that event, and the catalog holds one retained payload per distinct tuple. A descriptor with no key selectors has exactly one such tuple — the empty one — and therefore exactly one catalog entry, which is correct: it pins every field it cares about, so every event it matches looks the same in the dimensions it declared.

Scalar types are tagged on the wire and never coerced (`1`, `"1"`, and `true` are distinct). Numeric expected values use a canonical decimal string in control-plane input, Postgres JSONB, and snapshots; JavaScript `number` is not accepted. The canonical form has no exponent, leading `+`, redundant leading zero, trailing fractional zero, or negative zero; its scale is at most 28 and its unscaled magnitude must fit `rust_decimal::Decimal`'s 96-bit mantissa. This preserves values beyond JavaScript's safe-integer range and guarantees every committed selector can be installed by the engine.


#### Index Bindings

**An association carries an optional index binding, and this is what makes one descriptor enough.**

Definitions and descriptors have a many-to-many association using the stable logical `metric_definitions.id`. Definition saves replace associations atomically in the same snapshot transaction as the definition mutation. Enabled definitions require at least one active descriptor; an unassigned definition may exist only as a disabled draft. Unassigned enabled rows are omitted from required snapshot schema v3. Candidate fan-out deduplicates by logical definition ID, never by the version UUID written as `metric_id`; one evaluated definition may still emit multiple rows.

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

**Bindings are resolved by hash lookup, not by comparison.** The engine reuses the frozen sample-key construction (see [Event Sampling](events.md#event-sampling)): the values at an ordered path subset encode to length-prefixed `(path, type tag, canonical value text)` triples and hash to a `u128`. At index build time each association expands its binding's cross product into one hash per accepted combination; at event time the engine computes one hash per distinct bound path subset per matched descriptor and does a map lookup. The cross product is capped at **1,024 combinations per association** so a binding cannot make index construction unbounded.

That the binding and the [event catalog](events.md#event-sampling) share one hash construction is the point rather than a convenience: the catalog's key values are exactly the menu a binding is chosen from, so the values an operator clicks are values the system has provably observed, and the hash they produce is the hash the engine will compute on the next matching event.

Selectors and associations are authored through the Postgres control plane. Descriptor deletion is a **safe soft delete**: the descriptor is marked deleted and disabled, while metric associations, retained samples, and historical metric rows are preserved. Deleted descriptors do not appear in console lists or engine snapshots. Deletion is rejected only when an enabled metric would lose its last active descriptor; the conflict names those metrics so the operator can disable or reassign them first. There is no hard delete or cascade.

A descriptor carries the fixed **sampling retention metadata** used by the engine snapshot. Operators do not configure it per descriptor: sampling is enabled by default and the deployment-wide startup policy may disable future sampling (see [Event Sampling](events.md#event-sampling)).

A descriptor also owns the **default timestamp policy** for the metrics it schedules (see [Granularity & Timestamps](metrics.md#granularity--timestamps)). This is a default, not hidden execution context: the control plane resolves it into the single policy a definition evaluates with *before* serializing the snapshot, and a metric that sets its own complete policy overrides it entirely. An inheriting metric reached through several descriptors requires their defaults to be identical, so the same definition still behaves identically no matter which matching descriptor schedules it, and candidate deduplication by definition ID stays correct.

## Event Sampling

To make the authoring preview work against *real* payloads, the engine trickles a small sample of raw events into ClickHouse. We explicitly do **not** store every event — that would defeat the point of the system. What is stored is not a time series of samples but an **event catalog**: for each distinct event identity the system can see, one recent real payload.

**The unit of sampling is a key combination, not a descriptor and not a percentage of traffic.** A global sample rate is the wrong instrument — it drowns in samples from hot traffic while the rare shape a user most needs an example of may never get captured. Keying by descriptor alone is nearly as wrong: a descriptor that indexes by `eventName` matches many *different* events, and a time-ordered trickle of its payloads shows whichever ones happened to arrive, not one of each. So the sample scope is:

- **Descriptor scope** — the tuple of values found at that descriptor's [key selectors](events.md#data-descriptors), in declared order. `eventName=checkout, appName=web` and `eventName=refund, appName=web` are separate entries with separate quotas. A descriptor with no key selectors has exactly one entry.
- **Unmatched scope** — the event's **shape**: its top-level field names each paired with its JSON type, sorted. Before a descriptor exists there is no declared key to group by, and shape is the honest substitute — it is exactly the granularity at which “we are blind to this kind of traffic” is true.

Each replica keeps **at most one sample per key combination per five-minute interval** for descriptor scopes, and one per shape per minute for the unmatched scope. The consequence is the important part:

> Storage scales with **observed key-combination cardinality × active engine replicas** — bounded, and bounded by a quantity the operator declared — not with **event volume**, which is unbounded.

**Combination cardinality is capped per descriptor, in the engine.** Keying on a high-cardinality field (`userId`) would otherwise turn the catalog into an event store. Each replica admits at most **512 distinct combinations per descriptor**; beyond that, samples are skipped and counted (`bayou.samples.key_cardinality_skips`), and the control plane surfaces the cap on the descriptor so the fix — key on a coarser field — is visible rather than mysterious. The cap is per replica and per descriptor, so the fleet bound is `512 × descriptors × replicas` rows of at most 1 MiB each.

Rough footprint at 1,000 descriptors averaging 20 live combinations each, ~1 KB/event: **about 20 MB of live catalog per replica**, because the catalog holds one row per combination rather than one row per interval. Fleet estimates multiply by the maximum active replica count and allow up to one extra sample per combination after each replica restart.

**Engine-side mechanism.** Each replica has a small shared in-memory limiter keyed by `(descriptor UUID, key hash)`; if the interval has elapsed, it atomically reserves the scope before writing the raw payload alongside the normal metric write. This is O(1) per admitted sample, sized by live combination count, process-local, and safe across concurrent requests. Losing it on restart permits one early sample for each combination on that replica; the fleet-level bound and capacity estimate include that burst so the stateless property remains honest. A failed sample write conditionally releases its own reservation so a later request may retry without allowing concurrent oversampling. Removed descriptors are pruned lazily.

Sampling reuses the descriptor-resolution result that schedules definitions; the engine must not resolve descriptors a second time. It reads each matched descriptor's key paths out of the event to build the key tuple — a bounded number of direct path lookups (key selectors × matched descriptors), paid only while deployment sampling is enabled and never by the general extraction path. An event matching several descriptors is independently eligible for each. An accepted event matching none is eligible for unmatched sampling. Rejected elements are never sampled.

**The key hash and its encoding are frozen, for the same reason `label_hash` is.** The catalog's identity column is `key_hash UInt128`: SipHash-2-4 (128-bit *reference* construction, all-zero 16-byte key, digest read little-endian) over a length-prefixed encoding of `(path, type tag, canonical value text)` triples in the descriptor's declared selector order — the same construction as `LabelSet::label_hash`, for the same injectivity reason, and length-prefixed so no delimiter exists to forge. Values render as JSON scalars (`"checkout"`, `42.5`, `true`, `null`), so a string `"1"` and a number `1` are distinct entries rather than one plausible-looking merged one. Changing this encoding does not corrupt metrics — it forks the catalog, which self-heals within one TTL. That makes it less dangerous than `label_hash`, not safe to change casually.

The sample payload is the original per-element JSON text retained from the `RawValue` boundary, never a serialization of Zen `Variable`. This preserves decimal and lexical representation and avoids the known `Variable` serde truncation trap. Events larger than **1 MiB** are not sample-eligible: metric extraction continues, the skip is instrumented, and no partial/truncated payload is retained.

**Sample writes are best-effort and independently acknowledged from metric writes.** After the metric acknowledgement, planned samples and their quota reservations transfer to a bounded background worker; the producer response never waits for sample storage. An archive failure or a request cancelled before that transfer releases its unsubmitted reservations. The worker conditionally releases reservations and emits failure telemetry when ClickHouse rejects a write. A full or unavailable queue releases reservations immediately and is reported as a sample-write failure. Metrics and samples are separate ClickHouse writes and cannot commit atomically; delaying or failing ingestion after a metric commit would encourage a retry that duplicates metrics. Raw payloads never appear in logs, telemetry attributes, or client errors.

The sample writer does **not** retain idle HTTP connections. Sample traffic is deliberately sparse, so an otherwise healthy pooled connection routinely sits beyond ClickHouse's deployment-configurable `keep_alive_timeout`; reusing that half-closed socket loses the first best-effort write after an idle period. Each admitted background write therefore opens a fresh connection. The bounded sample rate pays the handshake cost in exchange for removing that deterministic first-write loss without adding an ambiguous POST retry after ClickHouse may already have committed the row.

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

- **Partitioning is by scope kind, not by month.** Replacement is per-partition, so partitioning by `sampled_at` would retain one row per combination *per month* and quietly break the invariant. No monthly-drop retention story is lost, because row-level `TTL expires_at` is the retention mechanism (see [Retention & Startup Policy](events.md#retention--startup-policy)).
- **Reads never assume a merge has happened.** Every catalog query resolves duplicates explicitly with `argMax(…, sampled_at)` grouped by `key_hash` — never a bare `SELECT`, and never `FINAL`. A duplicate row is a temporary and correct state.

`key_values` holds the JSON-encoded scalar for each key path (descriptor scope) or the JSON-encoded type name for each top-level field (unmatched scope). It is what lets the control plane offer “these are the key fields, these are their observed values, pick the combination you want” without reading a single payload.

Server-side reads have two shapes, both authorized, parameterized, and `private, no-store`:

- **Catalog** — the combinations for one scope, newest-seen first, with `key_values`, last-seen and expiry timestamps, and payload size, but **no payloads**. Default 50 entries, at most 200. Cheap enough to drive a live picker, and it doubles as the facet source: distinct key paths and their observed values are derived from the same result.
- **Payload** — exactly one combination's newest retained payload, base64 so JSON escaping has bounded expansion, under the same **2 MiB fully serialized response** bound. A payload that cannot fit is reported explicitly rather than truncated.

The per-scope catalog HTTP endpoints return a bounded newest-first window and state its cap; they do not promise a frozen snapshot while rows change or expire. ClickHouse credentials and payloads remain server-only except for the authorized response.

### Shared-field sample discovery

Descriptor and metric authoring use a separate authenticated, read-only `POST /api/control/sampling/discover` search. The body carries bounded static paths, text search, grouping, and a keyset cursor. Authorized live descriptor scopes and the unmatched scope are resolved by the server from the caller's independent sample permissions. No caller supplies an unrestricted scope list. A metric may request one descriptor UUID; the server verifies it against authorized live scopes and excludes unmatched samples for that request. Its bounded typed key filters narrow sibling value discovery using canonical stored key values, after latest-state resolution. Group-value search happens before pagination, so values beyond the first page remain discoverable. Existing per-scope payload routes reauthorize every payload read.

The query resolves the latest retained payload per `(scope kind, scope UUID, key hash)` before applying expiry, JSON field, and value filters. Grouping uses a selected scalar path (with a distinct missing/non-scalar group) or the sorted top-level field names. Pages contain sample references and bounded metadata, not payloads. Group labels are bounded; values over 2 KiB use a SHA-256 continuation token so large field values remain addressable without becoming large request bodies. These transient discovery tokens do not change stored sample identity. Counts are retained entries, including entries from overlapping descriptors; they are not unique event counts or traffic coverage. Discovery reads the existing bounded catalog and cannot recover events that sampling never retained.

Groups page in byte order of their grouping value; examples page by their immutable scope/key identity. New or expired entries can change later pages, so the UI exposes Refresh and does not claim snapshot pagination. Reads retain expiry filtering, typed parameters, response/time/memory limits, and explicit scan caps; exceeding a budget fails rather than silently returning a partial result. No storage schema, sample quotas, key encoding, or ingest behavior changes.

This is a **derived** design for a bounded observability sample catalog: resolve replacement state before content filtering (official context: [ReplacingMergeTree](https://clickhouse.com/docs/en/guides/replacing-merge-tree)). Per `schema-pk-filter-on-orderby`, authorized kind/scope predicates lead the read; per `agent-query-safety`, scan limits accompany output limits. `query-index-skipping-indices` was reviewed: no speculative index is added for arbitrary payload paths. No joins or insert changes are required.

### Sampling Unmatched Events

Descriptor-keyed sampling has a bootstrapping gap: it can only show you events for descriptors that **already exist**. But defining a *new* descriptor is exactly the case where you have no descriptor to key on yet.

Sample a hard-capped trickle of events that resolved to **zero** descriptors. That set is precisely "traffic BayouDB is currently blind to," which makes it useful for two things at once: authoring new descriptors, and as an operational signal that something is arriving unclaimed.

Unmatched sampling has a stable deployment-level `sample_scope_id` in Postgres and a 24-hour TTL. Each engine replica captures at most **one unmatched sample per distinct shape per minute**, independently of descriptor limiters, and admits at most **512 distinct shapes**, so the documented fleet bound multiplies by active replicas just like descriptor sampling.

Shape keying is what makes the unmatched scope useful rather than merely present: instead of “the last 20 events nobody claimed”, the operator sees “the 6 kinds of event nobody has claimed”, each with a real payload and its field names and types already extracted into `key_values`. Shared-field discovery can use these retained shapes as optional examples alongside samples from existing descriptors; choosing a shape never creates or changes a selector.

The engine emits an unmatched-event counter for every accepted event resolving to zero descriptors, not only for the capped subset retained in the catalog. The control plane surfaces the authorized shape catalog, but does **not** label catalog size as unmatched-event rate. A fleet-wide rate requires a telemetry backend and query contract; the UI rate is deferred until that backend is selected under [Observability](operations.md#observability).

### Retention & Startup Policy

Sampling is the only thing in BayouDB that writes raw payloads down — the aggregation path persists extracted values and nothing else. Because the system is deliberately unopinionated about incoming data, we cannot know what those payloads contain: emails, tokens, user identifiers, whatever a producer included. The bounded authoring catalog is therefore an explicit deployment policy, not an operator consent workflow.

**Sampling is enabled by default for every descriptor and for unmatched events.** Each engine process reads `BAYOU_SAMPLING_ENABLED` at startup; missing means enabled and `false` (case-insensitive) disables all future sample planning on that process. The setting does not affect metric extraction and does not purge retained rows. Descriptor samples retain for 7 days and unmatched samples for 24 hours.

Retention metadata and the stable unmatched scope identity ride in the engine snapshot. The console does not ask an operator to enable collection and does not present a runtime sampling switch.

Sample reads use explicit capabilities rather than inheriting broad authoring access: `descriptor_samples:read` and `unmatched_samples:read`. The deployment administrator receives both. A descriptor sample route also verifies that the descriptor exists; unmatched access never follows implicitly from descriptor access.

Sampling fields are part of required snapshot schema v3. The control plane and engine cut over atomically: row source, scoped labels, descriptors, definitions, ingestion keys, and sampling configuration are read and installed together. Missing or malformed required fields reject the refresh and preserve the last-known-good snapshot; no older snapshot schema is accepted.


ClickHouse can drive row expiry from a **column expression** rather than a fixed interval. The engine computes `expires_at` from the scope's fixed retention when it writes each row:

```sql
TTL expires_at
```

Also decided:

- **Access control** — descriptor and unmatched reads require their explicit sample capabilities and a valid scope.
- **No field-level redaction.** Tempting, but self-defeating: the entire value of a sample is seeing fields the user has *not* yet written a rule for.

Three behaviors of row-driven TTL follow from expiry being baked into each row:

- **Retention changes affect only rows written afterward.** If a future migration changes a scope's fixed TTL, existing catalog entries keep their original `expires_at` until the next sample for the same combination replaces them. A combination that has stopped arriving therefore ages out on the TTL it was written under.
- **Disabling sampling at engine startup stops future writes; it does not purge retained rows.** Authorized retained samples remain readable until they expire. Immediate erasure is a distinct future capability.
- **TTL expiry happens during merges, so `expires_at` marks eligibility, not an exact deletion deadline.** Phase 5's operational objective is removal within 24 hours after `expires_at`, measured by a bounded health query and alerted. Keep row-level TTL deletion enabled and tune `merge_with_ttl_timeout`; do **not** enable `ttl_only_drop_parts` while a part can mix scopes or expiry times. CI asserts the TTL expression and stored expiry, not wall-clock deletion. A compliance-grade deadline still requires an explicit purge path and independently verified SLA.

### Catalog exploration at scale

The main catalog uses a metadata-only read across authorized live descriptor scopes
and the authorized unmatched scope. Search applies to latest key metadata and readable
descriptor names before cursor pagination. Latest state is resolved with the
`(sampled_at, sample_id)` tie-breaker before expiration and search, so stale versions
cannot reappear. Pages contain at most 50 entries and bounded identity previews;
payloads load only for a selected scope/key through existing reauthorized routes.
Cursor pagination orders the bounded identity preview alphabetically, with immutable
scope/key identity breaking ties. It does not promise a frozen snapshot across refreshes. No per-second scans of a populated catalog or payload
parsing across the full catalog are needed. Query time, memory, scan, and response
ceilings fail explicitly. The engine's per-descriptor sample admission cap is unchanged;
large catalog browsing spans retained entries across descriptors and replicas.

This follows `schema-pk-filter-on-orderby` for tenant/scope filtering and
`agent-query-safety` for bounded reads. No new ClickHouse tables or indexes are needed.
