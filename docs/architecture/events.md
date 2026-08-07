# Event and sampling design

## Event Model

**Accepted and shipped since Phase 1.**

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

The request body is parsed once as JSON. If parsing fails, or the top level is neither an object nor an array, reject the whole request with `400` because element boundaries cannot be recovered reliably. A bare object becomes a one-event batch.

**That single parse establishes element boundaries and nothing more. Each element is then converted individually**, and a per-element conversion failure rejects that element alone. This is a constraint on the implementation, not an incidental detail of one: deserializing the batch as a single `Vec<Variable>` — or any whole-array typed deserialization — is **incompatible with the partial-failure contract**, because one unrepresentable number anywhere in the array fails the whole body and takes every valid event in it along. Batching the conversion looks like an obvious optimization, which is exactly why it is written down here as a thing not to do.

**Invalid individual elements are filtered, not fatal to an otherwise parseable array.** An array element is invalid when it is not a JSON object, or when it cannot be deserialized into the `Variable` Zen evaluates against. Later phases may add per-event validation that is knowable before writing, such as a definition's explicit reject-on-bad-timestamp policy. Valid events are written; rejected elements are reported by their original array index and a stable reason code.

```json
{ "accepted": 998, "rejected": [{ "index": 41, "code": "event_must_be_object" }] }
```

Two stable reason codes are defined. `event_must_be_object` applies from the first `/ingest` handler. `numeric_out_of_range` arrives with `Variable` conversion, and covers a number the conversion cannot represent in **either** direction: magnitudes above `rust_decimal::Decimal`'s ceiling, and magnitudes too small for it to hold — see [Metric Definitions](metrics.md#metric-definitions). One code for both, deliberately: underflow is as much out of range as overflow, and splitting them would tell a producer nothing it could act on differently.

The second code is an extension of these semantics rather than a change to them: the element is reported by index, counted in the rejected-events counter, and the rest of the batch is written normally. One unrepresentable number never fails a batch.

**Built in Phase 2.** The engine parses the top-level object or array into raw per-element JSON slices, then converts each object independently into Zen `Variable`. A number outside `rust_decimal::Decimal` is therefore reported as `numeric_out_of_range` for only that element; it does not reject the rest of the batch. Extraction traverses typed `Variable` values directly and never serde-round-trips them.

The reasoning matters more than the shape. All-or-nothing batching interacts badly with two decisions already made — [at-least-once with accepted duplicates](engine.md#delivery-semantics), and producers batching heavily. One invalid element in a batch of 1,000 should not force a retry of the 999 valid events. Partial acceptance keeps a producer bug from amplifying into metric corruption.

The tradeoff is that producers must read the response body to notice partial failure, and many will not. Mitigated by exposing a rejected-event counter in [Observability](operations.md#observability) so the operator sees it even when the producer ignores it.

**Write failures are write-group-scoped, not request-atomic.** After validation, the engine creates single-partition, single-block groups and acknowledges each independently. If a later group fails after an earlier group committed, the response reports both states; it never claims the full request rolled back. This is distinct from validation rejection and remains compatible with the accepted-duplicates delivery model described above. Note that group scoping describes how outcomes are *reported*, not that groups fail independently — see [Delivery Semantics](engine.md#delivery-semantics).

**Batches are capped at 10,000 events per request**, against a 16 MiB body limit. Both are enforced, and exceeding either is a rejection — `413` with the reason code `batch_too_large` — rather than a truncation. Silently dropping the tail of an oversized batch would be worse than refusing it outright, since the producer would have no way to learn which events it lost.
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

**Bindings are resolved by hash lookup, not by comparison.** The engine reuses the frozen sample-key construction (see [Event Sampling](events.md#event-sampling)): the values at an ordered path subset encode to length-prefixed `(path, type tag, canonical value text)` triples and hash to a `u128`. At index build time each association expands its binding's cross product into one hash per accepted combination; at event time the engine computes one hash per distinct bound path subset per matched descriptor and does a map lookup. The cross product is capped at **1,024 combinations per association** so a binding cannot make index construction unbounded.

That the binding and the [event catalog](events.md#event-sampling) share one hash construction is the point rather than a convenience: the catalog's key values are exactly the menu a binding is chosen from, so the values an operator clicks are values the system has provably observed, and the hash they produce is the hash the engine will compute on the next matching event.

Selectors and associations are authored through the Postgres control plane. Descriptor deletion is a **safe soft delete**: the descriptor is marked deleted and disabled, while metric associations, recommendation evidence, retained samples, and historical metric rows are preserved. Deleted descriptors do not appear in console lists or engine snapshots. Deletion is rejected only when an enabled metric would lose its last active descriptor; the conflict names those metrics so the operator can disable or reassign them first. There is no hard delete or cascade.

A descriptor also carries its **sampling settings** — whether raw payloads are retained for authoring, and for how long (see [Event Sampling](events.md#event-sampling)). Those fields arrive in Phase 5 and are not part of the Phase 3 schema.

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

Sampling reuses the descriptor-resolution result that schedules definitions; the engine must not resolve descriptors a second time. It does read each sampling-enabled matched descriptor's key paths out of the event to build the key tuple — a bounded number of direct path lookups (key selectors × sampling-enabled matched descriptors), paid only for descriptors an operator explicitly opted into retention for, and never by the general extraction path. An event matching several sampling-enabled descriptors is independently eligible for each. An accepted event matching none is eligible only for unmatched sampling. Rejected elements are never sampled.

**The key hash and its encoding are frozen, for the same reason `label_hash` is.** The catalog's identity column is `key_hash UInt128`: SipHash-2-4 (128-bit *reference* construction, all-zero 16-byte key, digest read little-endian) over a length-prefixed encoding of `(path, type tag, canonical value text)` triples in the descriptor's declared selector order — the same construction as `LabelSet::label_hash`, for the same injectivity reason, and length-prefixed so no delimiter exists to forge. Values render as JSON scalars (`"checkout"`, `42.5`, `true`, `null`), so a string `"1"` and a number `1` are distinct entries rather than one plausible-looking merged one. Changing this encoding does not corrupt metrics — it forks the catalog, which self-heals within one TTL. That makes it less dangerous than `label_hash`, not safe to change casually.

The sample payload is the original per-element JSON text retained from the `RawValue` boundary, never a serialization of Zen `Variable`. This preserves decimal and lexical representation and avoids the known `Variable` serde truncation trap. Events larger than **1 MiB** are not sample-eligible: metric extraction continues, the skip is instrumented, and no partial/truncated payload is retained.

**Sample writes are best-effort and independently acknowledged from metric writes.** After the metric acknowledgement, planned samples and their quota reservations transfer to a bounded background worker; the producer response never waits for sample storage. The worker conditionally releases reservations and emits failure telemetry when ClickHouse rejects a write. A full or unavailable queue releases reservations immediately and is reported as a sample-write failure. Metrics and samples are separate ClickHouse writes and cannot commit atomically; delaying or failing ingestion after a metric commit would encourage a retry that duplicates metrics. Raw payloads never appear in logs, telemetry attributes, or client errors.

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

- **Partitioning is by scope kind, not by month.** Replacement is per-partition, so partitioning by `sampled_at` would retain one row per combination *per month* and quietly break the invariant. No monthly-drop retention story is lost, because row-level `TTL expires_at` is the retention mechanism (see [Retention & Opt-In](events.md#retention--opt-in)).
- **Reads never assume a merge has happened.** Every catalog query resolves duplicates explicitly with `argMax(…, sampled_at)` grouped by `key_hash` — never a bare `SELECT`, and never `FINAL`. A duplicate row is a temporary and correct state.

`key_values` holds the JSON-encoded scalar for each key path (descriptor scope) or the JSON-encoded type name for each top-level field (unmatched scope). It is what lets the control plane offer “these are the key fields, these are their observed values, pick the combination you want” without reading a single payload.

Server-side reads have two shapes, both authorized, parameterized, and `private, no-store`:

- **Catalog** — the combinations for one scope, newest-seen first, with `key_values`, last-seen and expiry timestamps, and payload size, but **no payloads**. Default 50 entries, at most 200. Cheap enough to drive a live picker, and it doubles as the facet source: distinct key paths and their observed values are derived from the same result.
- **Payload** — exactly one combination's newest retained payload, base64 so JSON escaping has bounded expansion, under the same **2 MiB fully serialized response** bound. A payload that cannot fit is reported explicitly rather than truncated.

Cursor pagination over a mutable, dedup-on-merge table would be a lie, so the catalog endpoint does not offer one: it returns a bounded newest-first window and states its cap. ClickHouse credentials and payloads remain server-only except for the authorized response.

### Sampling Unmatched Events

Descriptor-keyed sampling has a bootstrapping gap: it can only show you events for descriptors that **already exist**. But defining a *new* descriptor is exactly the case where you have no descriptor to key on yet.

Optionally sample a hard-capped trickle of events that resolved to **zero** descriptors. That set is precisely "traffic BayouDB is currently blind to," which makes it useful for two things at once: authoring new descriptors, and as an operational signal that something is arriving unclaimed.

Unmatched sampling has its own deployment-level configuration in Postgres: `enabled`, `ttl_hours`, a stable `sample_scope_id`, and an optimistic-concurrency `revision`. It is **off by default**, separate from descriptor sampling, and defaults to a 24-hour TTL when enabled. Every write must present the current revision; a successful write increments it, so browser and MCP operators cannot silently overwrite each other. The configuration rides in the engine snapshot and every change bumps `snapshot_version`. Each engine replica captures at most **one unmatched sample per distinct shape per minute**, independently of descriptor limiters, and admits at most **512 distinct shapes**, so the documented fleet bound multiplies by active replicas just like descriptor sampling.

Shape keying is what makes the unmatched scope useful rather than merely present: instead of “the last 20 events nobody claimed”, the operator sees “the 6 kinds of event nobody has claimed”, each with a real payload and its field names and types already extracted into `key_values`. That is the exact input the descriptor wizard consumes — pick a shape, mark fields as key or match, and the descriptor exists.

The engine emits an unmatched-event counter for every accepted event resolving to zero descriptors, not only for the capped subset retained in the catalog. The control plane surfaces unmatched configuration and the authorized shape catalog, but does **not** label catalog size as unmatched-event rate. A fleet-wide rate requires a telemetry backend and query contract; the UI rate is deferred until that backend is selected under [Observability](operations.md#observability).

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

