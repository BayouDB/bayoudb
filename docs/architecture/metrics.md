# Metric extraction design

## Metric Definitions

A metric definition is simple but powerful. In plain terms:

> For events from this descriptor, matching these values, extract a VALUE and optionally some LABELS.

Example:

> If you see `eventName` `"foo"` from `appName` `"myApp"`, extract the value at `$.some.field` and the labels `$.platform` and `$.region` as cohorts for the aggregation.

In the control plane, choosing a label path proposes its final path segment as the output name (for example, `context.appName` → `appName`). Operators may override the proposed name; later path edits preserve an override and update only a name that is still the previous automatic proposal.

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

**`Decimal` bounds what BayouDB can ingest, and failure is isolated to one array element.** `Decimal::MAX` is ~7.9 × 10²⁸; a JSON number above it fails conversion of that event element, not the whole request. Ordinary metrics data sits comfortably inside the range — nanosecond epochs, `u64::MAX`, currency — but BayouDB ingests arbitrary user JSON, so a scientific measurement, a sentinel like `1e99`, or a JS client's `Number.MAX_VALUE` reaches it in normal operation. Such an event is rejected as an individual array element with the reason code `numeric_out_of_range`; see [Partial Failure](events.md#partial-failure). At the other end, magnitudes too small for `Decimal`'s scale round to zero under default features and error under `arbitrary_precision` — the same code covers that direction, since underflow is no less out of range than overflow. The upside of the same choice is exact decimal arithmetic with no floating-point drift, which is what billing-grade metrics want.

**Filters.** A definition may carry a boolean Zen condition. If it evaluates true, extraction proceeds; if not, the record is skipped entirely. Use `Expression<Standard>` and read `.as_bool()`: it reads naturally over the whole event and takes arbitrary boolean logic. `Expression<Unary>` returns a `bool` directly but requires the context to be an object with a `$` key holding the value under test — a decision-table convention that earns its keep only when matching one field against a list of candidate values.

**Wire format: JSON.** The contract between Postgres, the API, and the engine's index builder stays plain JSON — no schema registry, no binary encoding. Definitions are small and fetched on a 5–10s interval, so encoding efficiency is irrelevant here and legibility is worth more.

**Bounded cost per definition.** Zen rules are declarative — "extract this path," "compare this value" — not arbitrary code. That keeps evaluation time predictable and means one pathological definition cannot stall ingestion the way an embedded scripting language could. Worth preserving as a property: if a future feature wants arbitrary user code on the hot path, this guarantee is what it would be spending.

<!-- Open: label cardinality limits (see Non-Goals — deliberately unenforced for now) -->

### Granularity & Timestamps

Every incoming event needs a timestamp associated with it. Two sources:

1. **Wall clock** — when we received the event.
2. **A field** — e.g. the event carries `.timestamp`.

**The descriptor owns the default; a metric may override it.** Every descriptor carries a required, complete timestamp policy, and a metric that states nothing inherits it. Timestamps are a property of *how a producer emits events*, which is exactly what a descriptor already identifies, so the common case is configured once per event shape instead of retyped on every metric. A metric that genuinely differs sets its own complete policy, which then wins outright.

For (2) we support multiple encodings: epoch seconds, epoch millis, ISO 8601, etc.

**Parse failure is a user-chosen strategy.** A metric definition that extracts its timestamp from a field also declares its encoding explicitly — epoch seconds, epoch milliseconds, or RFC 3339-compatible ISO 8601 with a required timezone — and what to do when that field is missing, malformed, the wrong scalar type, pre-epoch, or outside ClickHouse's `0..=u32::MAX` second range: fall back to wall clock, or reject that definition's output for the event. Encoding is never inferred from numeric magnitude. There is no universally right failure policy: wall clock keeps data flowing but silently misattributes late or replayed events, while rejecting surfaces the producer bug at the cost of dropping data. The user owns that call per definition.

**The control plane resolves exactly one policy before the engine ever sees it.** An override is used as-is; otherwise the descriptors a definition is scheduled through supply the default. Because a definition is evaluated once per event, an *inheriting* metric may be reached through several descriptors only when their policies are identical in every respect, failure policy included. Differing defaults are rejected at authoring time with a message telling the operator to set an explicit override, and a descriptor edit that would create that ambiguity is refused. There is deliberately no descriptor precedence rule: any tie-break would silently pick one meaning for data the operator never chose.

The snapshot therefore still carries one required timestamp source per definition, and the engine's deduplication by definition ID remains safe and unchanged.

Timestamp source, field path, or encoding changes mint a new metric version; changing only the failure policy is non-breaking. This applies to inherited policy too: editing a descriptor's source, path, or encoding mints a new version for every inheriting metric attached to it — including disabled ones, so a later re-enable cannot resume an identity whose meaning changed underneath it — while a failure-policy-only descriptor edit mints nothing.

Whichever the source, the timestamp is **bucketed according to the metric definition's granularity**. The frontend accepts any positive whole-number interval in seconds and offers compact shortcuts for 5 seconds, 30 seconds, and 1 minute. The stored definition carries only the literal duration in seconds, so the engine never resolves a display label and the authoring UI can evolve without touching stored data.

The rounding happens in the engine, so the metric that arrives at ClickHouse **already carries its bucketed timestamp**. The target table never has to think about granularity.

**A metric version UUID is a pinnable target.** A derived metric (see
[Derived metrics](derived-metrics.md)) pins each of its inputs to one metric-version UUID, so a
breaking edit here — which mints a new version — does not silently change a published derived
calculation's meaning. It instead marks every dependent derived definition `needs_review` in
authoring and discovery, and accepting the new source version requires reviewing the mappings and
publishing a new derived version. Non-breaking edits retain the UUID and require nothing.

**Derived output granularity is the least common multiple of its inputs' stored granularities**, not
the driver's and not merely the larger one, and every bucket is aligned on the Unix epoch rather than
on the query range's start. BayouDB never splits a stored aggregate state, so 30-second and 45-second
inputs share no common boundary below 90 seconds, and a 5-second input cannot produce a 5-second
derived point when combined with a 1-minute one — the finer input is rolled up to the common width.
Giving the driver precedence would make the same pair of inputs answer differently depending on which
was chosen as driver, which is not a defensible contract. A requested output bucket must equal that
minimum or be an exact multiple of it.

### Scheduling & Indexing

One event may have zero or more metric definitions scheduled against it. To scale, we index definitions by descriptor **and by index binding**: resolve the event's descriptors, compute the binding hashes, then look up which definitions match.

Target complexity:

- **O(1)** to find definitions from a descriptor and a bound key combination.
- **O(k)** where *k* is the number of metric definitions matching that descriptor *and applicable to that key combination*.

This avoids scheduling definitions that have no business touching the event, saving a large number of CPU cycles.

**The binding is what keeps *k* small when the descriptor count is small.** Descriptor resolution narrows to "events on this index"; the binding narrows to "events on this index with these values". Without the second step, a deployment holding one `eventName` index has *k* = every definition, and the plan's whole selectivity claim would rest on operators creating one descriptor per event value — the opposite of the intended usage. Per matched descriptor the engine pays one hash per distinct bound path subset among that descriptor's associations, which is normally exactly one, plus one map lookup each. Definitions with no binding are held in a separate unconditional list per descriptor and cost nothing to include.

**Fan-out across descriptors is by design.** When an event resolves to several descriptors, each independently contributes its definitions — that is intended, not a bug to be suppressed with precedence rules.

**The one hard constraint: a given metric definition must be scheduled at most once per event.** A definition may be indexed under several descriptors, but by the time the engine sees it all execution policy — including timestamp source and parse-failure handling — is resolved onto the definition. Candidate collection therefore dedupes by definition ID before execution without losing behavior-bearing descriptor context. Otherwise a single event double-counts into one metric, which is the same corruption as a duplicate delivery but caused by configuration rather than retries — and far harder for a user to diagnose.

**Acceptance proof separates selectivity from deduplication, and proves both at one descriptor.** With 1,000 definitions on a *single* key-selector descriptor spread evenly over ten bound `eventName` values, the selectivity fixture proves at the engine scheduling layer that only the 100 definitions bound to the event's value produce statistics and rows. This is the fixture that matters, because it is the shape the product is designed around; a fixture using ten match-selector descriptors proves the index map works but says nothing about whether bindings narrow, and passed for both before bindings existed. A separate overlap fixture resolves two descriptors and proves a definition associated with both still executes once, and a third proves an unbound association still receives every value on its index.

