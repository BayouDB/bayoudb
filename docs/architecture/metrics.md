# Metric extraction design

## Metric Definitions

A metric definition is simple but powerful. In plain terms:

> For events from this descriptor, matching these values, extract a VALUE and optionally some LABELS. One scheduled definition evaluates once per event; its declared row source may yield zero or more metric rows.

Example:

> If you see `eventName` `"foo"` from `appName` `"myApp"`, extract one value per item from the declared event array, copy event-scoped labels to every row, and keep item-scoped labels with their corresponding value.

In scalar mode, the row source is the event and the workflow remains one value per event. In array mode, `rowSource: {kind: "array", expression: string}` selects an array of objects using one event-root Zen expression, compiled at index build and evaluated once after the event filter. Sources also expose the original event as `$event` (a reserved source-only alias) so the field picker can safely address unusual or reserved keys, e.g. `$event["match-results"]` or `payload["score-items"]`; event-scoped filters and labels are not given that alias. A field such as `results` is the simplest expression; `filter(results, #.won == true)` selects winners, and transforms may create new item objects. The value sees `{event,item}`, while filters, timestamps, and event-scoped labels see the original event. Source evaluation errors fail the definition; null/missing sources miss it; non-arrays fail it; empty arrays emit no rows. The returned array is checked against the 1,024-item limit before any row is emitted. Non-object items fail independently, preserving valid siblings. Item indexes refer to the selected array, not original payload positions. Selection/transforms retain typed Zen Variables and never serde-round-trip decimals. Array-source expression changes are version-bearing.

In the control plane, choosing a label path proposes its final path segment as the output name (for example, `context.appName` → `appName`). Operators may override the proposed name; later path edits preserve an override and update only a name that is still the previous automatic proposal.

Rules are expressed and evaluated with [Zen](https://github.com/gorules/zen) — specifically its standalone expression language, the `zen-expression` crate, pinned at `2.1.4`. It is MIT-licensed on every version, as are `zen-engine` and `zen-types`, with no copyleft and no CLA to consume; the crate is actively developed rather than parked.

**Phase 4 TypeScript compatibility is provided by the pinned Node binding.** `@gorules/zen-engine@2.1.7` is pinned alongside Rust `zen-expression@2.1.4` (upstream versions these packages separately); the published binding exposes the standalone synchronous evaluator and structured parser failures, although it still has no standalone compile function. The control plane forces the native parser/compiler by evaluating against an empty object, accepts only the expected `vmError` caused by absent runtime values, and normalizes parser/compiler failures into section and offset diagnostics. This distinction matters: valid arithmetic over a missing value produces a runtime `vmError` and must not be reported as invalid syntax. Shared fixtures run through both the Node binding and `bayou-core`, including decimal `42.5`, filter pass/skip, and string output.

Validation and pasted-event preview run in authenticated Node route handlers, not in the browser bundle, so the production runtime is the same long-lived Node deployment already required by the control plane. The editor debounces those handlers and discards stale responses. Preview sends the original JSON text; it rejects numbers that cannot be represented exactly across JavaScript and `rust_decimal` before parsing, rather than silently previewing a rounded unsafe integer. Every definition mutation runs the same server validator before opening its snapshot transaction.

Two properties make the Rust engine a good fit, both verified against the crate rather than assumed:

- It extracts values out of deserialized JSON directly — a rule is a dotted path (`payload.amount`) evaluated against the `Variable` the body was already parsed into, and arithmetic, string operations and comprehensions come from the same construct, so a value definition maps 1:1 onto one expression. No separate traversal layer.
- Rules are **compiled ahead of time.** `Isolate::compile_standard` / `compile_unary` produce an `Expression<Kind>` holding `Arc<[Opcode]>`, evaluated through `&self` and **synchronously** — no runtime, no future. `Expression` is `Send + Sync`, confirmed under 8 threads × 10,000 concurrent evaluations against one shared `Arc`, so the whole compiled index is shared across axum request tasks without a lock. Compilation happens when the index is built or refreshed, never per event. A malformed rule fails at `compile_standard`, which puts bad-rule errors at index-build time rather than in the hot path.

**`zen-expression` only — decision graphs stay off the hot path.** Zen v2's `DecisionEngine` precompiles graph/policy content, but our index already precompiles each standalone expression. A graph adds node scheduling and output-object construction without providing a feature our metric definition needs. Its `Decision::evaluate` remains asynchronous and carries `Rc`-based Variables across await points, requiring a local execution boundary rather than direct use in axum's `Send` handlers. The earlier ~65× graph overhead measurement was for 0.55, not v2; it is not a v2 performance claim. Reconsider graphs only for a product requirement for multi-node decisions, with a fresh representative comparison. See the [v2 upgrade review](../benchmarks/zen-v2-2026-10-14.md).

**Evaluation memory belongs to the synchronous evaluation call.** Compiled expressions remain immutable and shared. Zen v2 exposes `Expression::evaluate_with` for caller-owned VM reuse; it avoids allocating a VM stack for each expression without retaining an Isolate's lexer/compiler. Array fan-out reuses a local VM and Scope across items via `evaluate_with_scope`, updating the item binding on the existing context object. Both are dropped when that synchronous definition evaluation returns; no mutable VM state crosses an async boundary. Shared fixtures exercise recovery after nested-loop failures and assignment isolation. Do not put a mutable VM on the shared compiled definition or retain event data in thread-local caches.

**One event, one parse.** `Variable` is reference-counted, so cloning it is a refcount bump rather than a deep copy. Parse the event once and clone it into each scheduled definition's expressions; with *k* definitions that is one parse rather than *k*.

**Value types.** Either STRING or NUMERIC.

- Numeric → ClickHouse numeric aggregations (MIN, MAX, SUM, AVG, percentile, …) as separate columns via AggregatingMergeTree.
- String → aggregations such as COUNT DISTINCT via `uniq`.

**Extracted values are read out of `Variable` as typed values, never serde-serialized.** `Variable::Number` is a `rust_decimal::Decimal`, and older Zen versions without arbitrary precision serialized `42.5` as `42`. Upstream fixed that fractional truncation in 2.1.0; exact precision and typed extraction remain our contract. Pull the `Decimal` (or the string) out directly and hand it to the ClickHouse writer; that is both the correct path and the shortest one to a column. Enable the `arbitrary_precision` feature on the Zen crates and `serde_json` as defense in depth — with it, serialization round-trips correctly — but nothing on the extraction path may depend on that.

**Filters and timestamps are event-scoped.** A definition's boolean Zen filter evaluates once against the original event; if it is false, the whole definition is skipped. The value expression evaluates against the event in scalar mode and against `{event,item}` in array mode. The timestamp is resolved once and the resulting bucket is shared by every emitted row from that event.



**Bounded cost per definition.** Zen rules are declarative — "extract this path," "compare that value" — not arbitrary code. Array fan-out is bounded to 1,024 object items per definition/event, each request is bounded to 100,000 emitted rows, and rendered row payload retained during one request is bounded to 256 MiB. These fixed ceilings bound fan-out and retained output; they are not user-configurable. The returned-array cap does not bound work or intermediate allocation inside a Zen source expression (for example, filtering a larger input or constructing a range); event-size limits and the existing declarative-language boundary still apply, and this is not a VM instruction-budget guarantee. Worth preserving as a property: if a future feature wants arbitrary user code on the hot path, this guarantee is what it would be spending.



<!-- Open: label cardinality limits (see Non-Goals — deliberately unenforced for now) -->

### Granularity & Timestamps

Every incoming event needs a timestamp associated with it. Two sources:

1. **Wall clock** — when we received the event.
2. **A field** — e.g. the event carries `.timestamp`.

**The descriptor owns the default; a metric may override it.** Every descriptor carries a required, complete timestamp policy, and a metric that states nothing inherits it. Timestamps are a property of *how a producer emits events*, which is exactly what a descriptor already identifies, so the common case is configured once per event shape instead of retyped on every metric. A metric that genuinely differs sets its own complete policy, which then wins outright.

For (2) we support multiple encodings: epoch seconds, epoch millis, ISO 8601, etc.

**The control plane resolves exactly one policy before the engine ever sees it.** An override is used as-is; otherwise the descriptors a definition is scheduled through supply the default. Because a definition is evaluated once per event, an *inheriting* metric may be reached through several descriptors only when their policies are identical in every respect, failure policy included. Differing defaults are rejected at authoring time with a message telling the operator to set an explicit override, and a descriptor edit that would create that ambiguity is refused. There is deliberately no descriptor precedence rule: any tie-break would silently pick one meaning for data the operator never chose.

The snapshot carries one required timestamp source and one required row source per definition. The engine resolves the timestamp once after the event-scoped labels and before row emission; deduplication by definition ID remains safe and unchanged.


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

**The one hard constraint: a given metric definition is evaluated at most once per event.** A definition may be indexed under several descriptors, but by the time the engine sees it all execution policy — including row source, timestamp source, and parse-failure handling — is resolved onto the definition. Candidate collection therefore dedupes by definition ID before execution without losing behavior-bearing descriptor context. The evaluation may emit zero or more rows from its one row source; otherwise a single event could double-count into one metric through configuration rather than retries.

**Acceptance proof separates selectivity from deduplication, and proves both at one descriptor.** With 1,000 definitions on a *single* key-selector descriptor spread evenly over ten bound `eventName` values, the selectivity fixture proves at the engine scheduling layer that only the 100 definitions bound to the event's value produce statistics and rows. This is the fixture that matters, because it is the shape the product is designed around; a fixture using ten match-selector descriptors proves the index map works but says nothing about whether bindings narrow, and passed for both before bindings existed. A separate overlap fixture resolves two descriptors and proves a definition associated with both still executes once, and a third proves an unbound association still receives every value on its index.

