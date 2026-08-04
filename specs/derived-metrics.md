# Derived Metrics Specification

**Status:** Accepted
**Date:** 2026-08-02
**Planning target:** A bounded initiative that can be converted into an implementation plan after architecture and capacity review.

> **§16 proof gate closed on 2026-08-02.** The architecture decision, dependency-review contract, and
> caller trace are recorded in
> [`docs/architecture/derived-metrics.md`](../docs/architecture/derived-metrics.md), with summaries in
> `storage.md`, `metrics.md`, and `control-plane.md`. Both candidate SQL shapes were prototyped and
> proven semantically correct against ClickHouse `26.3.17.56`; **per-input subqueries is the selected
> execution shape**, and the shared scan is eliminated — at eight inputs over 24 hours it cost 9.4× the
> memory and 4.1× the wall time of the winner. Requirements 1–6 are closed.
>
> **The capacity decision is complete.** The worst measured cell (eight inputs,
> 24 hours, 1,000 series/source) needed 282.8 MiB against a 256-MiB *application
> setting*, so derived statements ship with a 512-MiB budget and half-budget
> spill thresholds. The laptop's 57.9 s server CPU / 14.0 s wall-clock result
> had ≈2× run-to-run variance; it is not an operand/range promise.
>
> Representative-hardware benchmarking is **not a release gate**. The shipping
> capacity harness remains an optional operator diagnostic and never grants an
> unmeasured capacity claim. Derived sources rely on the ordinary bounded Query
> API contract rather than a derived-specific advertised range.
>
> Implementation record: [`plans/completed/derived-metrics-implementation.md`](../plans/completed/derived-metrics-implementation.md).
> Gate record: [`plans/completed/derived-metrics-proof-gate.md`](../plans/completed/derived-metrics-proof-gate.md).
> Evidence: [`docs/benchmarks/derived-metrics-query-2026-08-02.md`](../docs/benchmarks/derived-metrics-query-2026-08-02.md).

## 1. Summary

BayouDB should add **Derived Metrics**: named, versioned, query-time calculations over one to eight existing metric aggregates. A derived metric is a first-class catalog object and reusable query source, not a Grafana-only expression and not another ingestion rule.

Users assemble a derived metric from metric inputs, align their labels through a guided driver-shaped model, build an arithmetic formula, preview the aligned values, and publish it. At query time ClickHouse aggregates every input, aligns rows by bucket and configured dimensions, applies the formula, and returns the final series. The Query API validates metadata and serializes the result; it must not join or calculate point sets in application memory.

“Derived Metric” is the product term. “Formula” is the calculation inside it. “Input” is one configured aggregate over a base metric.

## 2. Problem

The current metric model answers questions about one event-derived value at a time. It supports dynamic time rollup, partial-label rollup, filters, and multiple aggregate functions, but the Query API selects one logical metric definition per request. Cross-metric KPIs therefore have to be recreated in a client such as Grafana.

That has four costs:

1. Calculations are not reusable outside the client that created them.
2. Two dashboards can give the same KPI different meanings.
3. Label alignment is implicit and easy to get wrong.
4. Query clients must fetch and combine larger intermediate result sets themselves.

Examples include error percentage, conversion rate, average cost per request, cache hit rate, and the difference or ratio between two aggregates of the same metric.

## 3. Goals

1. Let an operator publish a reusable numeric calculation over one to eight metric inputs, from transforming a single metric to combining several.
2. Support both cross-metric calculations and multiple differently configured aggregates of one metric.
3. Make label alignment understandable to an operator who does not know SQL joins.
4. Support labels with the same meaning but different names.
5. Support a labeled metric combined with a global or less-detailed metric through explicit broadcast semantics.
6. Preserve dynamic time bucketing, output grouping, and output-label filtering.
7. Evaluate aggregation, alignment, missing-value handling, and arithmetic in one bounded ClickHouse statement.
8. Expose the same derived metric through BayouDB's Query API, query console, and Grafana datasource.
9. Keep published calculations historically inspectable and prevent breaking source-metric changes from silently changing their meaning.

## 4. Non-goals

The first release does not provide:

- materialized or ingestion-time derived values;
- joins between raw events;
- arbitrary SQL, JavaScript, or Zen expressions;
- derived-metric inputs to other derived metrics;
- recursive formulas or dependency graphs;
- arbitrary pairwise/full relational joins;
- Cartesian products between unrelated label sets;
- label-value transformations, case folding, lookup tables, or fuzzy matching;
- interpolation, nearest-time joins, window offsets, or comparisons to a prior period;
- carry-forward of missing values;
- alert rules or recording rules;
- automatic unit conversion;
- formulas over multi-valued percentile results;
- changes to ingestion, engine snapshots, or the ClickHouse metrics schema.

## 5. Existing constraints

The design must preserve these current contracts:

- Metric data is stored as mergeable aggregate states in ClickHouse and read from `metrics`.
- Stored rows are pre-bucketed at each metric version's granularity.
- Coarser output buckets must be exact multiples of every selected stored granularity.
- Partial-label rollup projects the full stored `Map` at query time and groups by that projection.
- `label_hash` is a merge key only and must not participate in read alignment.
- Query ranges are half-open `[from,to)`, UTC, non-empty, and at most 31 days.
- Final results retain the existing 1,000-series, 50,000-point, 10-second, 256-MiB ClickHouse, 8-MiB response, and authenticated `queries:read` boundaries.
- User identifiers, timestamps, label values, and filters remain typed ClickHouse parameters. Only allowlisted formula operators and aggregate expressions may be rendered by trusted server code.
- Nothing is deployed yet. The implementation should migrate every in-repository caller to the revised query contract in one pass rather than add compatibility shims.

## 6. Product decisions

### 6.1 First-class, query-time object

A derived metric is stored in Postgres and appears beside base metrics in discovery surfaces. It is not sent to the Rust engine because it has no ingestion behavior. It is evaluated only when queried.

A published derived metric has:

- a stable logical definition ID;
- a name, description, enabled state, revision, timestamps, and soft-delete state;
- one current immutable version and retained historical versions;
- a numeric output unit/format hint;
- one to eight inputs;
- one driver input;
- canonical output dimensions;
- a formula AST.

### 6.2 Inputs are scalar metric aggregates

Each input selects:

- an alias shown in the formula, such as `errors` or `successes`;
- one logical base metric and one pinned metric-version UUID;
- one scalar aggregation supported by that metric version;
- optional stored label filters;
- mappings from source labels to canonical derived dimensions;
- a missing-value policy.

Available scalar input aggregations are `count`, `min`, `max`, `sum`, `avg`, `first`, `last`, `variance`, `stddev`, `approx_distinct`, and one `percentile(level)`. A percentile input has exactly one finite level strictly between 0 and 1. `approx_distinct` is valid for string metrics because its result is numeric. Every other input aggregation follows the base Query API's value-type rules.

The same base metric and version may be used more than once with different aggregations, filters, or aliases. This is the inner-metric calculation path. Two configured uses of one base metric count as two inputs.

### 6.3 Source versions are pinned

Every derived-metric version pins each input's metric-version UUID. A breaking edit to a source metric must not silently change a published formula's meaning.

When a source metric mints a new current version:

- the existing derived version remains queryable against its pinned historical input;
- the derived definition is marked `needs_review` in authoring and discovery surfaces;
- it is not silently rebound;
- accepting the new source version requires reviewing mappings and creates a new derived-metric version.

Non-breaking source edits retain the metric-version UUID and require no derived version.

### 6.4 Driver-shaped alignment

One input is the **driver**. The driver defines which bucket/label rows can appear and owns the result grain. This is intentionally narrower than exposing relational join types.

The user chooses zero or more driver labels as the derived metric's canonical output dimensions. Each dimension has a stable internal ID and a user-facing name. The driver's selected source labels map one-to-one to those dimensions.

For every non-driver input and every canonical dimension, the user chooses one of:

1. **Match** — map one declared source label to the canonical dimension. Values match by exact string equality even when source label names differ.
2. **Broadcast** — the input has no key for this dimension and its value applies to every driver row at that dimension.

Source labels not mapped to canonical dimensions are rolled up before alignment. A non-driver cannot add a result dimension that the driver does not own. Consequently every non-driver input is at the same or a coarser grain than the driver, joins cannot multiply driver rows, and unrelated label sets cannot create a Cartesian product.

Examples:

| Driver dimensions | Non-driver mappings | Result |
| --- | --- | --- |
| none | none | one global series per bucket |
| `region` | `region` → `region` | exact regional alignment |
| `region` | `datacenter` → `region` | exact value alignment under different label names |
| `region`, `service` | `region` → `region`; broadcast `service` | regional value repeated across the driver's services |
| `region` | no mapping | global value repeated across driver regions |

Mapping label names does not transform label values. An operator who maps `datacenter` to `region` asserts that both labels carry the same exact value vocabulary.

### 6.5 Query-time grouping

A derived metric declares its available canonical dimensions, but a query may request any subset through `groupBy`, including `[]` for a global rollup.

For the requested subset:

- the driver is aggregated by the selected driver labels;
- each non-driver is aggregated by only the requested dimensions it maps;
- omitted dimensions are rolled up;
- an input that maps none of the requested dimensions is global within the bucket and broadcasts to all driver rows.

The formula is always evaluated after each input has been re-aggregated to its required query grain. Ratios are never computed per fine-grained series and then summed or averaged, because those operations are generally not equivalent.

### 6.6 Time alignment

All duration buckets share one alignment origin: the Unix epoch in UTC. The query range's `from` timestamp never becomes a new origin, so range selection cannot shift one input's windows relative to another.

The driver does not give its stored granularity precedence. The common width is the **least common multiple**, not merely the larger width. A requested `bucketSeconds` must equal that width or be an exact multiple of it.

| Input granularities | Minimum derived bucket | Behavior |
| --- | --- | --- |
| 5 seconds and 1 minute | 1 minute | Merge twelve 5-second states into each minute and align them with the 1-minute state. This is identical whichever input is the driver. |
| 30 seconds and 45 seconds | 90 seconds | Merge both inputs onto shared 90-second, epoch-aligned boundaries. A 45-second bucket is invalid because it cannot contain whole 30-second states. |
| 1 minute and 5 minutes | 5 minutes | A 5-minute request is valid; 10 minutes is also valid; 1 minute is rejected. |

BayouDB never splits a stored aggregate state. A 1-minute input therefore cannot produce a 5-second derived point, even when the 5-second metric is the driver. The finer input is rolled up to the common width instead.

No interpolation, nearest-bucket matching, or partial overlap exists. Inputs align only when their coarsened output-bucket timestamps are equal.

`excludeInProgress` applies once to the derived output bucket. When true, the current bucket is omitted until its end boundary has passed.

### 6.7 Missing data

The driver controls row existence. If the driver has no row for a bucket and label set, the derived metric emits no point even if another input has data.

Each non-driver input has one explicit missing-value policy:

- **Omit result** (default): a missing aligned input becomes `NULL`; normal arithmetic propagates `NULL`, so no point is emitted.
- **Use zero**: a missing aligned input is replaced with numeric zero before the formula runs.

The UI must not infer zero from absence. Choosing zero is an operator assertion and is shown in review text. There is no carry-forward or interpolation.

Division is safe by contract. A zero or missing denominator produces `NULL`, never `Infinity`, `NaN`, an exception, or a fabricated zero. Any non-finite final value is treated as invalid upstream data and is not serialized.

### 6.8 Formula language

The stored formula is a typed AST, not free-form text. The first release supports:

- input references;
- finite numeric constants;
- binary `+`, `-`, `×`, and safe `÷`;
- unary negation;
- explicit grouping inherent in the tree.

The AST must be acyclic, contain at most 64 nodes, reference only inputs belonging to the same derived version, and use every configured input. Aliases are presentation metadata; compilation uses generated internal identifiers.

The authoring UI may offer templates, including:

- **Error share:** `100 × errors ÷ (successes + errors)`
- **Error-to-success ratio:** `100 × errors ÷ successes`
- **Average from components:** `total ÷ count`
- **Difference:** `actual - baseline`

The product must distinguish the first two templates because both are commonly called “error percentage” but have different denominators.

### 6.9 Versioning

Changes that alter emitted values or series identity create a new derived version:

- source metric version;
- input aggregation or percentile;
- input filter;
- driver selection;
- dimension definition, name, or mapping;
- missing-value policy;
- formula;
- output unit/format.

Name, description, enabled state, and soft deletion are logical-definition metadata and do not mint a version. Optimistic revision checks apply to mutations.

## 7. Conceptual persistence model

The implementation may normalize differently, but the persisted contract must represent these concepts without opaque executable text:

```text
DerivedMetricDefinition
  id, name, description, enabled, revision, deletedAt, createdAt, updatedAt

DerivedMetricVersion
  id, definitionId, version, isCurrent, driverInputId,
  outputDimensions[], formulaAst, outputUnit, createdAt

DerivedMetricInput
  id, derivedVersionId, alias,
  sourceDefinitionId, sourceMetricVersionId,
  aggregation, filters[], labelMappings[], missingPolicy
```

A dimension mapping records `sourceLabelName -> outputDimensionId`. Broadcast is represented by the absence of a mapping for that input/dimension, but the authoring draft must record that the user explicitly confirmed it. Persisted state must not confuse an unfinished mapping with a deliberate broadcast.

Derived metadata is not part of the engine snapshot and must not bump the engine's `snapshot_version` unless a future shared control-plane invalidation contract explicitly requires it.

## 8. Query contract

The Query API should use one discriminated source selector rather than parallel metric-only and derived-only request shapes. The clean target shape is conceptually:

```json
{
  "source": {
    "kind": "derived_metric",
    "definitionId": "derived-logical-uuid",
    "version": { "mode": "current" }
  },
  "from": "2027-01-15T08:00:00Z",
  "to": "2027-01-15T09:00:00Z",
  "bucketSeconds": 300,
  "groupBy": ["region"],
  "filters": [
    { "label": "region", "op": "in", "values": ["us", "eu"] }
  ],
  "seriesLimit": 100,
  "pointLimit": 50000,
  "excludeInProgress": true
}
```

The base-metric source variant carries the existing metric version selection and aggregation. The derived variant does not accept a caller-supplied aggregation because its input aggregates and formula are part of the published definition.

Derived query filters name canonical output dimensions and use the existing `in`, `not_in`, and `not_like` semantics. Filters restrict driver rows. A broadcast input is not independently filtered by a dimension it does not own.

The response remains a deterministic series envelope with source kind, stable definition ID, selected derived-version UUID/integer version, sorted labels, ascending buckets, and finite numeric points. Empty reads return `series: []`.

The exact endpoint version is an implementation-planning decision, but all web-console and Grafana callers must move to the discriminated contract in the same pass. Do not retain a dual request parser or deprecated aliases.

Metadata discovery must return both base and derived catalog entries while exposing only what visual clients need. A derived entry includes its name, description, current version, status, minimum granularity, canonical dimensions, output unit, and a human-readable formula summary. It does not expose SQL or credentials.

## 9. ClickHouse execution contract

A derived query executes as one ClickHouse statement with this logical shape:

1. Resolve and validate the derived version and every pinned source version in Postgres.
2. Build one aggregate subquery per input over `metrics`.
3. In each subquery:
   - select the pinned `metric_id`;
   - apply that input's stored filters;
   - apply the common time range;
   - coarsen `bucket_ts` to the requested output bucket;
   - project mapped source labels to canonical dimension names;
   - group and merge the selected aggregate state.
4. Use the driver subquery as the final row set.
5. `LEFT JOIN` each non-driver on output bucket plus the canonical dimensions it maps. A fully broadcast input joins on bucket only.
6. Apply configured missing-value policies.
7. compile the allowlisted formula AST to a trusted SQL expression with safe division;
8. apply final output filters, ordering, series/point bounds, and `FORMAT JSONEachRow`.

The joins must preserve nullable missing values rather than ClickHouse type defaults. Every input subquery is unique at its join key before joining. The planner must reject a definition if that invariant cannot be proven from its driver-shaped mappings.

The Next.js process may resolve metadata, validate the request, build typed parameters and trusted SQL fragments, execute the statement, and validate/serialize returned rows. It must not fetch independent input series, construct label maps for joining, or evaluate formulas point by point.

Possible SQL shapes such as repeated CTE scans versus one shared metric scan are implementation choices to benchmark on the pinned ClickHouse version (`26.3.17.56`). They do not change the semantic contract above.

## 10. Authoring experience

Derived-metric authoring is one compact guided workspace, not a SQL editor and not a page of text boxes. Every step shares the same layout: the step's own controls beside one preview panel, so an operator is never asked to remember what the last screen said.

### Step 1 — Inputs

- Open as a blank workspace with a single `Add input` action. Nothing is pre-pinned and no empty row is presented.
- Configuring an input is one transactional dialog: source metric version, alias, scalar aggregate, optional percentile level, optional source filters, and — for a non-driver — the missing-value policy. Cancel mutates nothing; Save applies the whole input atomically. Filters use compact exact-set `in` / `not in` rows, with observed-value suggestions for the current preview range and custom exact values.
- **Saving the dialog is the aggregate confirmation.** There is no separate confirmation checkbox; the operator chose the aggregate in the dialog and pressing Save is that choice.
- The searchable version picker shows metric name, `vN`, current/historical, value type, stored granularity, and labels. Current is the default. Reusing the same source in several slots is allowed.
- Only the aggregates the pinned value type admits are offered. An unsupported aggregate is never presented and therefore never rejected afterwards.
- Saved inputs render as one compact row/card: identity (alias and source/version), configuration (aggregate/grain, filter count, missing policy), and fixed trailing Primary, Edit, and Remove actions. No expanded per-input form remains on the page.
- Exactly one input is the **Primary** — the input that shapes result rows, the driver. It is a single-selection control: the first input takes it automatically, and the current Primary cannot be unselected into an invalid state.
- Two through eight inputs. The count is stated (`n of 8`) and Add is disabled at eight.
- A change that would discard existing alignment or a referenced formula warns once, naming exactly what will be cleared. Ordinary draft removal is immediate.

### Step 2 — Align

- Alignment is a direct manipulation canvas, not a wall of buttons.
- The first band holds the driver and its declared label chips. Clicking (or dragging) a driver label into the result-dimension lane declares a canonical dimension. **Selecting the label is the confirmation** — there is no separate dimension confirmation checkbox. Each dimension carries an inline unique-name edit and Remove.
- A dimension preserved by source review with no driver label yet exposes an empty socket; connecting a driver label to it repairs that dimension in place, keeping its canonical ID and name.
- A global (labelless) driver states the purposeful one-series-per-bucket outcome. A labelled driver with no selected dimensions states that all of its labels will be rolled up. Zero dimensions is a valid alignment.
- The second band is a scrollable tablist of the non-driver inputs, labelled `{alias} · {answered}/{dimensions}`. Only the active input's connections are drawn, so a legal seven-input, thirty-two-dimension metric never becomes unreadable.
- Each non-driver answers every dimension exactly once, by construction: connecting one of its source labels to a dimension is a **match**; connecting the reusable Broadcast chip is a **broadcast**. Connecting a source label that already answers another dimension *moves* that answer rather than duplicating it.
- Drag and click/keyboard reach the same transitions. Escape cancels, Delete clears a connected target, and one polite live region announces select, move, connect, clear, and cancel.
- Exact-name candidates are shown as dashed suggestions and are never applied on their own. A source label reads `Rolled up` only once every target is answered.
- Align offers a **preview of its own**: the aggregated, aligned raw input values per driver row, with no formula compiled. Results are bounded and paginated while wizard navigation stays fixed; the raw-value table remains the Align view.

### Step 3 — Calculate

- The formula is handwritten as an expression over the operator's own aliases, with caret-aware autocomplete over those aliases. Aliases are user-facing names, not identifiers the operator has to learn.
- Accepted syntax is aliases, decimal or exponent constants, `+ - * /` (ASCII or the display glyphs `× ÷ −`), unary minus, and parentheses. Implicit multiplication and unknown tokens are refused with the offending source range highlighted.
- The visible text is compiled to the typed AST on every edit. **Only the typed AST crosses the API, persistence, and SQL boundary** — the text and its autocomplete state stay in the browser.
- What is shown is what executes: while the visible text does not compile, neither preview nor publish may run, even though the last valid tree is retained so an incomplete edit does not destroy working work. Calculate preview is chart-first for meaningful time series and retains an exact-value table.
- Templates are an ephemeral helper behind `Use a template`. Choosing one generates a candidate, but preview and publish always execute the visible Formula only after the operator explicitly applies the template; applying it over non-empty text says it will be replaced.
- The node budget (`n/64`), per-input coverage, and the glyph-rendered parse of the current text are shown beside the field.
- Divide-by-zero and missing-input outcomes are omitted preview points with a stated reason, never generic query failures.

### Step 4 — Review and publish

Review is sectioned, and each section links back to the step that owns it:

- name, description, and output unit;
- the calculation in plain language;
- the pinned source metric versions, aggregates, filters, missing-value choices, result dimensions, mappings, and which inputs broadcast;
- minimum granularity;
- preview evidence and current sample coverage.

A blank name blocks publishing only. It never blocks a preview: preview asks whether the calculation is right, and the metric's name is not part of that question. A successful preview is not a publish requirement.

Publishing creates the logical definition and version atomically. Editing a value-bearing field clearly states that a new version will be created.

## 11. Catalog and Grafana behavior

- The control-plane navigation gains a distinct **Derived metrics** catalog and authoring route. Base metric authoring remains event/extraction focused.
- The query console's source picker includes both kinds and adapts controls to the selected source.
- Grafana's metric picker includes derived metrics with a clear derived badge, formula summary, dimensions, minimum granularity, and status.
- Selecting a derived metric does not present base aggregation chips; the published formula is the value. The user may still choose output grouping and filters.
- Grafana and the query console call the same Query API. Neither receives intermediate input series or re-evaluates the formula.
- `needs_review`, disabled, or deleted dependencies are visible in discovery. Historical explicit-version access remains possible under existing authorization rules.

## 12. Validation and failure behavior

Authoring must reject:

- fewer than one or more than eight inputs;
- an input alias collision;
- an unpinned, missing, or non-queryable source version;
- an aggregation incompatible with the source value type;
- a formula with unsupported nodes, more than 64 nodes, foreign input references, cycles, or unused inputs;
- duplicate canonical dimension names;
- mapping one source label to multiple output dimensions;
- mapping several source labels from one input to one output dimension;
- any non-driver dimension not owned by the driver;
- a minimum granularity whose least common multiple exceeds the maximum query range;
- more than 32 canonical dimensions;
- more than 20 stored filters across all inputs or more than 50 unique values in one filter.

Query-time validation must reject:

- unknown or incompatible derived versions;
- groupings or filters on undeclared canonical dimensions;
- output buckets finer than or not divisible by the minimum granularity;
- a request exceeding existing range, series, point, request, response, memory, or execution limits;
- metadata drift that violates a persisted invariant.

Errors use the existing structured error envelope and must not include formula SQL, ClickHouse SQL, credentials, hosts, or upstream bodies.

## 13. Security and resource controls

- Read authorization remains `queries:read`; derived-definition mutations use the same control-plane mutation capability and same-origin protections as metric-definition mutations.
- Tenant and source ownership are resolved server-side. A derived definition cannot reference another tenant's metric version.
- The formula compiler accepts only persisted enum variants and generated aliases. No stored or request field is interpolated as SQL.
- Source IDs, times, filter labels, and filter values are typed parameters.
- Final `seriesLimit` and `pointLimit` still apply. Input count, AST size, dimensions, and stored filters add planning-time cost bounds.
- The driver-shaped invariant guarantees that joins cannot produce more rows than the driver aggregate before final filtering.
- ClickHouse time and memory settings remain the hard execution boundary. Failure returns the generic upstream/limit error; it does not trigger an application-memory fallback.
- Query observability should record derived definition/version IDs, source count, requested range/granularity, output rows, duration, and ClickHouse limit failures without logging credentials or user filter values.

## 14. Worked examples

### 14.1 Error share with identical labels

Inputs:

- driver `successes`: `count(success_metric)`, labels `region`, `service`;
- `errors`: `count(error_metric)`, labels `region`, `service`, missing policy `Use zero`.

Dimensions: `region`, `service`.

Formula: `100 × errors ÷ (successes + errors)`.

Both inputs aggregate to the requested bucket and dimensions, align exactly, and produce one percentage per driver series. If no error row exists, the explicit zero policy produces 0%. If successes and errors are both zero, safe division omits the point.

### 14.2 Same meaning, different label names

The driver uses `region`; the error metric uses `datacenter`. The author maps `datacenter` to the canonical `region` dimension. `us` aligns with `us`; `US` does not align with `us`.

### 14.3 Global target against regional actuals

The driver `actual` has `region`. `target` has no labels. The author confirms broadcast for `region` and calculates `100 × actual ÷ target`. ClickHouse aggregates one target value per bucket and joins it by bucket to every driver region. The Query API never duplicates target points in memory.

### 14.4 Partial overlap

The driver has `region`, `service`; the second input has only `region`. The author maps `region` and broadcasts across `service`. The second input is first aggregated once per region/bucket, then joined to every driver service in that region.

### 14.5 Inner-metric calculation

One base metric is used twice:

- `total`: `sum(checkout_amount)`;
- `observations`: `count(checkout_amount)`.

Formula: `total ÷ observations`. The planner may optimize the identical scan, but the saved object still has two explicit inputs and the same alignment semantics as a cross-metric formula.

## 15. Acceptance criteria

1. An operator can publish and query an error-share derived metric from two numeric base metrics without writing SQL or a Grafana expression.
2. The same derived ID returns equivalent values through the query console, direct Query API, and Grafana datasource.
3. Two source labels with different names align only after an explicit mapping and exact value equality.
4. A global non-driver input can be explicitly broadcast across a labeled driver, and the review screen states that choice.
5. A partially labeled non-driver can match shared dimensions and broadcast across the driver's remaining dimensions without multiplying driver rows.
6. Unmapped extra source labels are rolled up before the formula is evaluated.
7. Querying a subset of derived dimensions re-aggregates every source to that subset before calculating the formula.
8. A missing non-driver value omits the result by default and becomes zero only when the author selected `Use zero`.
9. Division by zero emits no point and never returns a non-finite JSON value.
10. With 5-second and 1-minute inputs, the minimum derived bucket is 1 minute in either driver direction; a 5-second request is rejected, and the 5-second states are rolled up onto the same epoch-aligned minute boundaries.
11. Reusing one base metric with two aggregates produces a valid inner-metric formula.
12. A breaking source-metric edit marks dependents `needs_review` and does not silently rebind their pinned source UUIDs.
13. Updating a value-bearing derived field creates a new immutable derived version; metadata-only edits do not.
14. ClickHouse performs source aggregation, alignment, missing-value handling, and formula evaluation in one statement. The Query API receives only final output rows.
15. Malformed formulas, invalid mappings, unsupported aggregations, and resource-limit violations fail with structured, non-sensitive errors.
16. Derived statements execute with the bounded 512-MiB ClickHouse budget, null-preserving joins, and half-budget external aggregation/sort spill thresholds. Capacity measurements are operational evidence, not a release gate or an unmeasured operand/range promise.
17. An operator can publish and query a single-input derived metric such as `requests * 100`: the sole input is the driver, so the wizard asks no match-or-broadcast or missing-value question, the minimum bucket is that input's own stored granularity, the statement performs one scan and no join, and a constant-only formula is still rejected because every configured input must be referenced.

## 16. Planning and proof requirements

Before implementation planning is approved:

1. Add an architecture decision describing driver-shaped alignment, pinned source versions, and ClickHouse-only evaluation.
2. Prototype the SQL shape against ClickHouse `26.3.17.56` with nullable `LEFT JOIN` behavior, exact label-name remapping, a fully broadcast input, a partially mapped input, missing rows, and safe division.
3. Benchmark at least two, four, and eight inputs using the existing Phase 6 high-cardinality query shape. Measure elapsed time, server CPU, peak memory, intermediate rows, and response rows.
4. Choose the shared-scan or per-input-subquery implementation from measurements, not aesthetics.
5. Trace the query-contract migration through the web query console, Query API metadata, Grafana datasource, authentication tests, integration fixtures, durable query docs, and architecture docs.
6. Define dependency-status queries and source-version review UX before schema implementation so stale derived metrics cannot be silently presented as current.

## 17. Relevant current files

- `docs/architecture/metrics.md` — metric extraction, types, labels, granularity, and version semantics.
- `docs/architecture/storage.md` — aggregate states, partial-label rollup, query contract, and capacity findings.
- `docs/architecture/control-plane.md` — guided authoring and visual-client principles.
- `docs/query-api.md` — current single-metric Query API contract.
- `apps/web/lib/query/contract.ts` — request limits and validation.
- `apps/web/lib/query/metadata.ts` — logical definition/version resolution.
- `apps/web/lib/query/sql.ts` — trusted ClickHouse aggregate SQL builder.
- `apps/web/lib/query/service.ts` — metadata validation and final row serialization.
- `apps/web/lib/db/schema.ts` — metric logical/version persistence patterns.
- `apps/web/components/console/query-console.tsx` — current visual query builder.
- `apps/grafana-datasource/` — Grafana discovery, editor, and query fan-out.

## 18. Design rationale

ClickHouse supports standard `LEFT` and `FULL` joins, but exposing their relational vocabulary would not make the product safer or easier to use. The selected driver-shaped model is deliberately constrained: one input defines observable rows and dimensions; every other input is unique at the same or a coarser grain. This directly handles same labels, renamed labels, partial labels, and no labels while ruling out accidental many-to-many joins.

The formula stays above stored aggregate states rather than raw events. That preserves BayouDB's current storage model, keeps the Query API thin, and makes a published KPI available to every client instead of only the dashboard that assembled it.

## 19. External reference

- [ClickHouse JOIN clause](https://clickhouse.com/docs/reference/statements/select/join) — supported join types, equality-key rules, nullable join behavior, and join-algorithm constraints to verify in the SQL prototype.
