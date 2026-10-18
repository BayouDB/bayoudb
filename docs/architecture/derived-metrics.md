# Derived metrics: driver-shaped alignment and query-time evaluation

**Equation** is the operator-facing name for a derived metric. The internal `derived_metric` discriminant, `/metrics/derived` routes, database tables, TypeScript domain symbols, and Query API wire values remain derived-metric contracts.

A **derived metric** is a named, versioned, query-time calculation over one through eight pinned base metrics, optionally composed through named analyses. It is a first-class catalog object and a reusable query source — not a Grafana-only expression, not an ingestion rule, and not a materialized table. [`specs/derived-metrics.md`](../../specs/derived-metrics.md) is the product specification; this page is the durable record of the architectural decisions it settles and the contracts everything downstream must hold to.
## Operator terminology and automatic alignment

**Base metric** is the operator-facing name for the internal `driver` contract. Internal fields such as `driverSlot`, database columns, AST nodes, and Query API values remain unchanged. The base metric decides which buckets and label combinations appear.

For a new one-input equation, authoring defaults to every label from the base metric as an ordered output dimension with the same name and confirmed mapping; zero labels means global. Later inputs automatically map only labels with exactly the same name to those existing dimensions. Non-matches remain explicitly unanswered and are never broadcast. Alignment stays collapsed for the automatic one-input case unless the operator chooses to customize dimensions; additional inputs expose alignment decisions in the same workspace, and removing back to one restores the automatic state.


## 1. Semantic boundary

The boundary below is what makes the feature implementable in one bounded ClickHouse statement. Each decision exists to close a specific failure mode, and relaxing any one of them reopens it.

| Decision | Rationale |
| --- | --- |
| A derived metric is a **separate Postgres-owned logical definition with immutable versions**, stored beside metric definitions and never sent to the engine. | It has no ingestion behavior, so it has nothing to contribute to the engine snapshot. Reusing the metric-definition tables would force every base-metric reader to understand a row shape that has no `metric_id` in ClickHouse. Logical ID plus immutable versions is the same two-UUID lifetime already established for metrics in [Storage](storage.md), so history stays inspectable under one model. |
| Every derived version **pins each input's base metric-version UUID**. | A breaking edit to a source metric mints a new version UUID. Without pinning, a published KPI would silently change meaning when someone edited an unrelated metric. Pinning makes that change visible as a review task instead of a value drift. |
| Every input of every derived version references a base definition in the **same namespace** as the derived logical definition. | A derived metric is a claim about a set of metrics an operator owns together; a formula silently reaching into another team's namespace would make namespace-scoped authorization unenforceable later and namespace-scoped reading a lie now. The rule is checked on create, update, draft preview, source review, publish validation, dependency probing, and query resolution, so there is no path that can establish a cross-namespace pin. |
| Exactly one input is the **driver**; it owns the result's rows and its dimensions. | This is the whole safety argument. The driver's aggregate is the final row set, so the join can never emit a row the driver does not have, and it can never emit more rows than the driver has. Exposing relational join types instead would put many-to-many multiplication and Cartesian products one misconfiguration away, with no way for the planner to prove otherwise. |
| Every non-driver is **match-or-broadcast per canonical dimension**, chosen explicitly. | Match aligns on exact string equality of values, so two labels with different names (`datacenter` → `region`) align without transforming values. Broadcast repeats one coarser value across the driver's rows at that dimension. Together these cover same-labels, renamed-labels, partial-labels, and no-labels, and every non-driver is unique at its join key by construction. A non-driver may never introduce a dimension the driver does not own. |
| Source labels a non-driver does not map are **rolled up before alignment**. | Grouping each input to exactly its join key is what guarantees join-key uniqueness. It also makes the formula evaluate at the requested grain rather than per fine-grained series, which matters because a ratio of sums is not the sum of ratios. |
| Each non-driver carries an **explicit `omit` or `zero` missing policy**. | Absence and numeric zero are different claims. `omit` (the default) propagates `NULL` and emits no point; `zero` is an operator assertion, shown in review text. The UI must never infer zero from absence, and there is no carry-forward or interpolation. Division renders safely, so a zero or missing denominator yields `NULL` rather than `Infinity`, `NaN`, or a fabricated zero; non-finite finals are rejected as upstream corruption. |
| Buckets are **epoch-aligned in UTC**, and the minimum width is the **least common multiple of every pinned input's stored granularity**. The driver gets no precedence. | One shared origin means range selection cannot shift one input's windows relative to another's. LCM rather than "the larger width" is required because BayouDB never splits a stored aggregate state: 30s and 45s inputs share no common boundary below 90s. Giving the driver precedence would make the same pair of inputs answer differently depending on which one was picked as driver, which is not a defensible contract. A requested `bucketSeconds` must equal that minimum or be an exact multiple of it. |
| The formula is a **typed AST**, never executable text. | Only allowlisted node kinds and generated internal identifiers reach SQL. Nothing persisted or request-supplied is interpolated. Aliases are presentation metadata. The AST is acyclic, at most 64 nodes, references only inputs of its own version, and uses every configured input. The wizard lets an operator *write* the formula as an expression over their own aliases, but that text is compiled in the browser and discarded: the alias expression is an input method, not a transport format, and there is no expression parser on the server. While the visible text does not compile, nothing may be previewed or published — otherwise the operator reviews one formula and executes another. |
| Evaluation is **one ClickHouse statement**. The Next.js process performs **no joins and no formula evaluation**. | Aggregation, alignment, missing-value handling, and arithmetic all happen server-side; the API receives only final output rows. Fetching independent input series and combining them in application memory would move an unbounded intermediate result set through Node, defeat the 256-MiB ClickHouse boundary as the real limit, and reintroduce exactly the client-side combination this feature exists to remove. |
| There is **no engine snapshot change, no ingestion change, and no ClickHouse-schema change**. | Derived metadata is not serialized into the snapshot and must not bump `snapshot_version`. Reads use the existing `metrics` table, the existing mergeable aggregate states, and the existing partial-label rollup. |
| Authoring confirmations are **acts, not checkboxes**. Saving the input dialog *is* the aggregate choice; connecting a driver label to a result dimension *is* that dimension's confirmation; connecting a source label or the Broadcast chip *is* that non-driver's match-or-broadcast answer. | A confirmation checkbox beside a control the operator just used asks the same question twice and trains them to tick it without reading. The draft-only flags (`aggregationConfirmed`, `driverMappingConfirmed`, `confirmedBroadcastDimensionIds`) still exist and are still required for publish, but the UI writes them from the act that answers them, and a source-review re-pin is the one thing that withdraws them. |
| Validation has **four distinct questions**, not one boolean: transport shape, alignment-preview validity, calculation-preview validity, and publishability. | A preview is asked *about* an incomplete draft — that is the entire point of previewing — so answering it with publish-grade rules produces `Request validation failed` on a draft that could be executed perfectly well. Alignment preview compiles no formula and needs neither a name nor a formula; calculation preview needs the formula but still not a name; only publish needs the name and the draft-only confirmations. No write caller may reach a preview-grade mode by default. |

**One input is the degenerate case of the same model, not a second model.** A version may configure one through eight inputs. With exactly one input that input is necessarily the driver, so: there are no non-driver joins and no `LEFT JOIN` in the statement; there are no match-or-broadcast answers and no label mappings to give; there are no missing-value substitutions, because the missing policy only ever described a non-driver's absent rows and driver evaluation ignores it; the minimum bucket is the sole input's own stored granularity, since the least common multiple of one width is that width; and the formula must still reference every configured input, so it combines that one input with constants and a constant-only formula stays invalid. Nothing about this case is special-purpose: the general per-input-subquery builder emits one scan, an empty join list, and the same projection.

Consequences worth stating plainly: derived metrics cannot be inputs to other derived metrics; there are no recursive formulas or dependency graphs; and the existing 1,000-series, 50,000-point, 10-second, 256-MiB, 8-MiB, and `queries:read` boundaries all remain in force unchanged.

**Namespace containment is a lifecycle rule, not a rewrite.** Its consequences fall out of pinning rather than being added to it. An unreferenced base definition may move between namespaces after creation. A base definition pinned by *any* historical `derived_metric_inputs.source_definition_id` — including a pin owned by a soft-deleted derived metric — may not, and the attempt is the lifecycle conflict 409 `Cannot move a metric that is pinned by a derived metric`. A **published** derived definition is therefore namespace-immutable: its retained pins make the one guarded, non-cascading move that policy allows unreachable, and `updateDerivedMetricUsing` answers a differing `namespaceId` with 409 `Published derived metrics cannot move between namespaces`. There is no cascading move, no partial move, and no pin rewriting — immutable versions and their pinned UUIDs are never touched, which is the same guarantee §1 already makes about source edits. `derived_metric_inputs` continues to pin `sourceDefinitionId` plus `sourceMetricVersionId`; a source is never resolved or persisted by name, so a rename in either catalog cannot move a pin.

## Console composition and preview

Compose keeps pinned inputs, multiline arithmetic, alignment, and bounded evidence
in one workspace; Review owns publication. Formula text still compiles to the same
AST. Draft previews support both series and whole-range evaluation through the
production builder. Whole-range previews forbid an interval and merge each input
before evaluating arithmetic, matching the catalog and chart-equation query semantics.
Chart/table results preserve gaps, omission reasons, and their original label schema
while edits mark them stale. Optional automatic refresh is cancellable and coalesced;
invalid text never executes the previous AST. Exploration uses the analysis endpoint. Promoting an analysis into a named calculation makes it part of the versioned equation and its production preview.

## Chart equations in Grafana

Optional [series ranking](series-ranking.md) selects final output groups before
sampling; range scores evaluate merged inputs once, while peak/latest score the
unsampled formula values. Ranking adds a scoring evaluation to the chart read.

Optional [chart sampling](chart-sampling.md) runs after alignment, arithmetic,
and completed-bucket filtering. It preserves undefined-value gaps. Budget
discovery re-evaluates each input, so sampled queries perform two scans per
pinned input for unranked requests; unranked unsampled queries and previews keep
the original statement shape. Ranked sampled requests can evaluate each input
four times (score plus chart for each sampling evaluation).

Queries and equation inputs support an optional `offsetSeconds`: a non-negative
whole number, at most 366 days, defaulting to zero. Positive offsets read the
earlier half-open window `[from-offset,to-offset)`. These are fixed UTC durations,
not calendar arithmetic. Each input shifts its stored timestamps forward before
epoch bucketing and joining, so `now - yesterday` aligns on the requested timeline
even when the offset is not a multiple of the output interval. Offsets must be
multiples of each affected source's stored granularity; stored states cannot be
split. A query-level offset adds to saved input offsets, with the same total cap.
Range mode merges the shifted input windows and anchors the result at the original
`from`. Missing history follows the existing missing policy. Offsets are immutable
version-bearing input settings on saved equations. No ingestion/schema change in
ClickHouse is needed. Per `query-join-filter-before` and
`schema-pk-filter-on-orderby`, shifted bounds filter the original `bucket_ts`
inside each input scan; only the output bucket expression shifts timestamps.

For offset series, `excludeInProgress` checks completion in each input's actual
source window against query time. A completed historical bucket remains readable
when displayed at the current time. Range mode retains its stored-bucket check.

Catalog and chart equations also accept `timeMode: "range"`. Each input merges
all selected stored buckets to one value per mapped label group **before** joins
and formula evaluation (`query-join-filter-before`). A range ratio is the ratio
of merged inputs, not an average or sum of bucket ratios. No LCM interval is
needed; `bucketSeconds` is forbidden. The driver still owns the row set, missing
policies and safe division still apply, and empty input CTEs must not manufacture
zero rows. With `excludeInProgress`, each CTE excludes its unfinished stored
buckets before merging. The API anchors the single point at `from`, omits the
chart equation's `bucketSeconds`, and Grafana emits a numeric-only stat frame.
Time-series mode continues to use LCM alignment and gap markers.

A **chart equation** is an ad-hoc, panel-owned calculation. It is stored in the
Grafana target, never in the BayouDB catalog. `POST /api/query/v1/equation` accepts
one through four base-metric inputs, each with a stable slot, an explicit metric
version number, one aggregate (one level for percentiles), and optional filters;
the formula travels as the same bounded typed AST used by stored equations.
The editor compiles visible arithmetic text using the shared expression compiler.
Invalid text cannot execute an older AST. A query credential with `queries:read`
can execute it without definition-authoring permissions.

All inputs must resolve in the request's tenant and namespace. Each input carries
an explicit `groupBy` array; there is no equation-level grouping field. The first
input in array order is the base metric and defines the output dimensions and row
set, independent of its stable letter/slot. Each later input groups by a subset
of those dimensions, matching by exact label name and value. Omitted dimensions
are rolled up before alignment and broadcast over the base metric's rows;
`groupBy: []` explicitly means one total per time bucket. Each input's selected
labels and filters must exist on its own pinned version. Filters remain local to
their input, including filters on labels rolled up by that input. No grouping or
filter is implicitly copied from another input.

This reuses the stored-equation planner's match-or-broadcast mappings and keeps
each joined input unique at its join key. There is no Cartesian alignment,
label renaming, nested equation input, all-version read, or missing-as-zero option.
Every input must appear in the formula. Missing matched or broadcast values omit
the corresponding base-metric point. Changing or removing an input never silently
rewrites another input's grouping: invalid subsets stay visible and pause automatic updates.
The editor offers only the base input's selected labels that a later input owns,
plus any invalid saved selections so the operator can remove them.

For population shares, A can group unique users by region and platform while B
groups the same metric by region (share within region) or by nothing (global
share). Distinct-count states merge independently at each input's grain; totals
are never sums of already-finalized group counts. Overlapping populations and
approximation mean percentages need not sum to 100%.
Division by zero leaves gaps. The shared LCM bucket and existing request, execution,
and response budgets apply. Execution reuses the stored-equation planner and
result validation; no client or Node joins, arithmetic, or catalog writes occur.
The response identifies the source as `inline_equation`, includes the effective
`bucketSeconds`, and carries no invented stored-equation/version identity. Grafana
inserts one null marker between discontinuous result buckets so its default
rendering shows a gap without expanding all absent buckets.

The editor offers **Metrics** for catalog sources and **Formula** for a chart
equation, selected with underlined text controls. Compact lettered rows keep filters beside
their inputs. A compact multiline formula editor updates automatically after a
400 ms pause in editing; Run now (Ctrl/Cmd+Enter) can bypass that delay. Text examples offer percentage,
ratio, difference, and sum formulas. Per-input split controls include an explicit
total choice and explain which input defines the chart groups. A compatible
interval and an optional legend name follow below.
Input filters belong to their row and share the catalog editor's searchable value
picker. Discovery queries each input as a base metric at its pinned version; the
equation itself need not be valid to discover values. Suggestions are scoped to
the namespace, source version, label, other completed filters, and panel time
range. Saved rows preload suggestions; stale responses cannot replace newer
discovery, and a failed row offers an explicit retry.
Versions are pinned on selection. Manual version controls live in a collapsed
**Advanced** section; an input pinned to an older version is named in its summary.
Switching versions is explicit. Formula edits are saved immediately. Valid changes
to the expression, inputs, filters, offsets, grouping, interval, or legend run after
the debounce. Invalid or incomplete equations cancel pending runs and show their
validation issue without requesting replacement results. Newer edits replace pending
runs; leaving the formula editor cancels them. Enter inserts a newline. Removing an input
never renumbers its peers. Namespace changes clear the equation's inputs.

## 2. Dependency status and review UX

This contract is settled **before** any schema plan, because the failure it prevents is a schema-shaped one: a status query that silently drops the rows it should be reporting on.

### Computing status

Status is computed with a **left join / anti-join from every pinned input** of the derived version. The driving side of the query is the set of pinned inputs, not the set of resolvable sources. A pinned input whose target row no longer exists must appear in the result as an issue; an inner join would make it vanish and report the definition as healthy.

Every pinned input yields zero or one issue. Issue precedence, highest first:

| Precedence | Issue | Meaning |
| --- | --- | --- |
| 1 | `unavailable` | The input cannot be resolved to a queryable source at all. |
| 2 | `deleted` | The source logical definition is soft-deleted but the pinned version row is intact. |
| 3 | `disabled` | The source logical definition exists and is not deleted, but is disabled. |
| 4 | `superseded` | The pinned version is intact but is no longer the source's current version. |

`unavailable` covers exactly these conditions, in the order they are classified:

- the pinned metric-version row is missing (`missing_version`);
- the source logical definition is missing (`missing_definition`);
- ownership does not match (`ownership_mismatch`) — the pinned version belongs to a different tenant or a different logical definition than the input records;
- the source definition belongs to a different namespace than the derived definition (`namespace_mismatch`), rendered to operators as `Source belongs to another namespace`;
- the source has no current-version row (`missing_current_version`);
- the resolved metadata is structurally non-queryable (`non_queryable`) — for example a value type or stored granularity that cannot satisfy the input's aggregation or the version's minimum bucket.

`namespace_mismatch` is a corruption defense, not an expected state: creation, update, and review all refuse to write such a pin, so read-time detection exists for the case where one was introduced outside those paths. Ranking it above `non_queryable` matters — a cross-namespace source is the more fundamental fact about the pin, and reporting a granularity complaint about a metric the reader should not be reading at all would send the operator to the wrong repair.

### Reporting status

- A **live, enabled** derived definition is `needs_review` when any input has any issue, and `current` when no input has an issue.
- A **disabled** derived definition is `disabled`, regardless of its inputs. Disabled is a state of the derived object itself and is not a dependency verdict.
- An `unavailable` issue additionally makes **query resolution fail explicitly**. It does not return partial data, does not substitute the current source version, and does not drop the affected input from the formula. Every other issue class remains fully queryable.

`superseded`, `disabled`, and soft-deleted-but-intact pinned versions therefore remain available to both current and explicit-historical queries. The pinned data is still correct; only its provenance has changed, and that is a review signal rather than a read failure.
### Overview inputs

Every current-version input is readable without entering Edit as
`alias = aggregate(source metric · pinned version)`. Percentile inputs render their level in the
same compact formula. The overview keeps driver state, filter count, and non-driver missing policy
beside each input. Source display metadata is control-plane-only; it does not enter Query API
discovery. A missing source renders an explicit unavailable fallback while the Issues section retains
the dependency reason.


### Review source update

`Review source update` is an explicit authoring action on a derived definition with issues. It:

1. substitutes the sources' **current** version UUIDs into a **draft**;
2. withdraws the **aggregate confirmation** of every re-pinned input, because a new version can change the value type and the stored granularity;
3. when the **driver** was re-pinned, clears **every input's** label mappings and broadcast answers plus every dimension's driver label and confirmation — the whole alignment, not only the driver's half;
4. requires an explicit **new-version publish** to take effect.

Step 3 is one rule, applied identically by the server route and by the browser's own driver-change transitions, so the two can never disagree about what a driver change invalidates. Clearing the driver's dimensions while retaining an unchanged non-driver's mappings would leave a draft asserting that `successes.region` still aligns to a dimension whose driver label is now unknown: an answer to a question that no longer exists. A non-driver re-pin invalidates only that input's own answers.

Canonical dimension **IDs and names survive** in all cases. Only their driver label and confirmation are cleared, so the alignment canvas presents the operator's existing dimensions as empty sockets to reconnect rather than making them re-derive the result shape from scratch.

It **never** rebinds saved inputs automatically. A published derived version's pinned UUIDs are immutable for the life of that version. Auto-rebinding would make the pinning decision in §1 decorative.

## 3. Contract trace: the atomic query-contract cutover

Nothing is deployed. The implementation plan that follows this gate migrates every in-repository caller in **one pass**, with no dual request parser, no deprecated top-level aliases, and no compatibility shim.

### Request

`POST /api/query/v1` stays at `v1`. Its top-level `definitionId`, `version`, and `aggregation` are **replaced** by a discriminated `source`:

| `source.kind` | Owns | Forbids |
| --- | --- | --- |
| `"metric"` | `definitionId`, the existing `version: { mode: "current" \| "number" \| "all" }` selection, and the existing `aggregation` (including `percentiles`). | — |
| `"derived_metric"` | `definitionId` and `version: { mode: "current" \| "number" }`. | A caller-supplied `aggregation` — the published formula *is* the value. `version.mode: "all"` — an all-history derived read has no single formula or minimum granularity to answer with. |

`from`, `to`, `bucketSeconds`, `groupBy`, `filters`, `seriesLimit`, `pointLimit`, and `excludeInProgress` are shared and unchanged in meaning. Derived `groupBy` and `filters` name canonical output dimensions; filters restrict driver rows and are applied to the driver and every non-driver that owns the filtered dimension, before rollup. A broadcaster is never independently filtered on a dimension it does not own.

### Metadata

`GET /api/query/v1/metadata` becomes a **base/derived catalog union**. A derived entry exposes:

status, minimum granularity, canonical dimensions, output unit/format hint, a human-readable formula summary, and its dependency issues.

It exposes **none of**: the formula AST, generated or rendered SQL, input stored filters or filter values, source credentials, or ClickHouse hosts. Discovery is what a visual client needs to build controls, not a definition export.

### Response envelope

The generic envelope is fixed **now**, before the benchmark, so that serialized capacity bytes and the caller migration are both measurable against the shape that will actually ship:

```json
{
  "apiVersion": "v1",
  "source": { "kind": "metric" | "derived_metric", "definitionId": "uuid" },
  "from": "...",
  "to": "...",
  "series": [
    {
      "sourceVersionId": "uuid",
      "version": 3,
      "measurement": { "kind": "derived" },
      "labels": { },
      "points": [{ "bucket": "...", "value": 0 }]
    }
  ]
}
```

`measurement` is one of `{ "kind": "derived" }`, `{ "kind": "aggregate", "aggregation": ... }`, or `{ "kind": "percentile", "level": ... }`.

This envelope explicitly preserves:

- **deterministic ordering** — labels emitted in UTF-8 key order, points ascending by bucket, series ordered deterministically;
- **base percentile identity** — a percentile read keeps its level on the series through `measurement.kind: "percentile"` rather than folding levels into an object-valued point, so a panel can still identify which level it charted;
- **finite values only** — non-finite results are rejected as upstream corruption, never serialized;
- **empty reads as `series: []`** — never fabricated zeros;
- **the existing limits** — 1,000 series, 50,000 points, 8-MiB response, 31-day range, 10-second and 256-MiB ClickHouse bounds;
- **the `queries:read` boundary** — identical for both source kinds.

`sourceVersionId` generalizes the current `metricId`: for a metric source it is the selected metric-version UUID; for a derived source it is the selected derived-version UUID.

### Caller trace

Every file below exists today and must change in the same pass.

| File | What must change |
| --- | --- |
| `apps/web/lib/query/contract.ts` | `QueryRequest` gains the discriminated `source`; `parseQueryRequest` parses one source union instead of top-level `definitionId`/`version`/`aggregation`, rejects caller aggregation and `mode: "all"` for `derived_metric`, and validates `groupBy`/`filters` against canonical dimensions for derived sources. Limit constants are unchanged. |
| `apps/web/lib/query/metadata.ts` | `listQueryDefinitionsUsing` returns the base/derived catalog union; a derived resolver joins the derived version, its inputs, and every pinned source version, and computes the §2 status with the left-join/anti-join. `resolveMetricVersionsUsing` stays the metric-source path. |
| `apps/web/lib/query/sql.ts` | Gains the derived builder implementing the selected execution shape (§4) beside `buildMetricQuery`/`buildMetricVersionsQuery`. Both remain trusted-fragment builders over typed parameters. |
| `apps/web/lib/query/service.ts` | `executeMetricQueryUsing` dispatches on `source.kind`, fails explicitly on an `unavailable` dependency issue, and serializes both kinds through the one envelope. `MAX_QUERY_VERSIONS` continues to bound the metric `all` path only. |
| `apps/web/lib/query/types.ts` | `QuerySeries`/`QueryResponse` become the envelope above: `metricId` → `sourceVersionId`, plus `measurement` and the `source` discriminator. `ResolvedMetricVersion` gains a resolved-derived sibling. |
| `apps/web/app/api/query/v1/route.ts` | Request body shape only; authentication, capability check, and ordering are unchanged and must stay ahead of parsing. |
| `apps/web/app/api/query/v1/route.test.ts` | Request/response fixtures move to the discriminated shape. **Carry forward** the authentication-before-parse, authentication-before-storage-access, and response-cap cases unchanged in intent; add the derived-source equivalents. |
| `apps/web/app/api/query/v1/metadata/route.ts` | Serves the catalog union and derived version resolution, still exposing no extraction expressions, samples, SQL, filter values, or credentials. |
| `apps/web/app/api/query/v1/metadata/route.test.ts` | **Carry forward** the capability checks; add derived catalog entries and dependency-issue assertions. |
| `apps/web/integration/postgres.live.ts` | Query bodies move to the discriminated shape. **Carry forward** browser-session/query-key equivalence and restricted-key denial; add a derived-source pass through the same two credential paths. |
| `apps/web/integration/browser/phase6-query.pw.ts` | Query bodies and console assertions move to the discriminated shape. |
| `apps/web/scripts/query-capacity.ts` | Capacity request/response bodies move to the discriminated shape; the `--derived-proof` mode added at this gate is proof-only and is not promoted to production code. |
| `apps/web/scripts/grafana-live.ts` | Live datasource exercise moves to the discriminated shape. |
| `apps/grafana-datasource/src/types.ts` | `BayouApiRequest`/`BayouApiResponse` mirror the discriminated request and the envelope; `BayouQuery` carries a source kind; `BayouDefinitionMetadata` carries derived status, dimensions, minimum granularity, and formula summary. |
| `apps/grafana-datasource/src/contract.ts` | `buildApiRequest` emits `source`; `targetAggregations` yields no aggregations for a derived target; `SCALAR_KINDS` remains the metric-source vocabulary. |
| `apps/grafana-datasource/src/datasource.ts` | Query fan-out is per charted function for a metric source and exactly one request for a derived source. |
| `apps/grafana-datasource/src/editors.ts` | Metric picker shows a derived badge, formula summary, dimensions, minimum granularity, and status; selecting a derived metric hides aggregation chips while keeping grouping and filters. |
| `apps/grafana-datasource/src/mapping.ts` | `responseToFrames` reads `sourceVersionId`/`measurement`; a derived series frames as one value field with no aggregation suffix. |
| `apps/grafana-datasource/tests/datasource.test.ts` | Request/response fixtures and fan-out expectations for both source kinds. |
| `apps/grafana-datasource/tests/editors.test.ts` | Derived-source editor behavior: badge, hidden aggregation controls, retained grouping/filters. |
| `apps/grafana-datasource/tests/build.test.ts` | Confirm the bundle/externals contract still holds after the type and editor changes. |
| `docs/query-api.md` | Rewrite the request section around `source`, document the derived variant's forbidden fields, and replace the response envelope. |
| `docs/testing.md` | Record the derived integration/browser coverage and the derived capacity harness alongside the existing Phase 6 conventions. |
| `docs/architecture/storage.md` | Query API v1 contract subsection adopts the discriminated request and the generic envelope, and references the selected derived execution shape. |
| `docs/architecture/metrics.md` | Note that a metric version UUID is a pinnable derived-input target and that breaking edits produce `needs_review` dependents. |
| `docs/architecture/control-plane.md` | Add the derived-metrics catalog/authoring route and the dependency-review surface to the authoring principles. |

**Preserved coverage.** The migration is a contract change, not a security change. These must carry forward with equivalent assertions:

- `apps/web/lib/auth/query.test.ts` — machine-key (`byq_`) acceptance and revocation.
- `apps/web/app/api/query/v1/route.test.ts` — authentication before request parsing, authentication before any storage access, and the response-cap behavior.
- `apps/web/app/api/query/v1/metadata/route.test.ts` — capability checks on discovery.
- `apps/web/integration/postgres.live.ts` — browser-session and query-key result equivalence, and restricted-key denial.

**Every source kind uses the same `queries:read` boundary.** There is no derived-specific read capability, no derived-specific credential, and no relaxation of the authentication ordering for either kind.

## 4. Proof status

Specification §16 forbids approving an implementation plan until the architecture decision exists, the SQL shape is prototyped against ClickHouse `26.3.17.56`, and the 2/4/8-input capacity is measured. Sections 1–3 above close requirements 1, 5, and 6.

Requirements 2–4 are closed by measurement, not by preference. Two bounded statement shapes are prototyped and benchmarked against the pinned server: **per-input subqueries** (one physical `metrics` scan per pinned input, driver rows preserved by nullable `LEFT JOIN` on bucket plus matched dimensions) and **shared scan** (exactly one physical `metrics` scan, expanded per input slot by `ARRAY JOIN`, aligned through per-input `Map(String, Float64)` lookups keyed by a collision-free length-prefixed canonical join key). Both must return byte-identical ordered results across the semantic fixture set before any timing is recorded.

**Selected execution shape: per-input subqueries.** One aggregate CTE per pinned input, each merging
its own state to a scalar before any join; the driver CTE is the final row set; nullable `LEFT JOIN`s
on output bucket plus matched dimensions, bucket only for a full broadcaster; `join_use_nulls = 1`.

Measured on 2026-08-02 against ClickHouse `26.3.17.56` at three cardinalities and reported in
[`docs/benchmarks/derived-metrics-query-2026-08-02.md`](../benchmarks/derived-metrics-query-2026-08-02.md).

**The shared scan is eliminated.** It failed 7 of 9 cells at 10,000 series per source and 6 of 9 at
1,000, and was worse on every axis wherever both completed. The cause is structural: sharing one
`GROUP BY` across slots with heterogeneous aggregations forces the whole allowlisted aggregate block —
`quantilesDDMerge` and `uniqCombinedMerge` included — to be materialised for every group in every
slot. Collapsing `N` scans into one is not a saving when the price is `N` × the full aggregate
vocabulary. Do not revisit this shape without changing that cost.

Three findings the implementation must carry:

1. **The join is not the cost, and must not be "optimised".** Merging to scalars inside each CTE
   reduces 9.2 M state rows to 14.7 K joined rows at eight inputs — a 630× reduction. No rejection in
   any run occurred in a join operator; every one was in `MergeTreeSelect`, `AggregatingTransform`, or
   a timeout. Cost scales with inputs × rows scanned per input, nothing else.
2. **`join_use_nulls = 1` is correctness, not tuning.** With it off, an unmatched `LEFT JOIN` reads as
   Float64 zero and the query emits a point that should not exist, silently breaking the omit policy.
3. **Set the spill thresholds.** Self-hosted ClickHouse gives GROUP BY and ORDER BY no memory ceiling
   of their own; Cloud enables both by default. `apps/web/lib/clickhouse/client.ts` currently sets
   `max_memory_usage` and `max_execution_time` but neither `max_bytes_before_external_group_by` nor
   `max_bytes_before_external_sort`. Adding them converts a class of hard `MEMORY_LIMIT_EXCEEDED`
   failures into slower successes and should ship with the implementation.

Semantics are settled: every §§6.4–6.8 fixture passes, and wherever both candidates executed a cell
their complete ordered result sets were byte-identical. **The driver-shaped model in §1 is validated.**

### Capacity requirements

At 1,000 series per source, the closed shape-selection study found that
per-input subqueries clear eight of nine cells under the old 256-MiB base-read
setting. The ninth — eight inputs over 24 hours — used **282.8 MiB and 57.9 s
of server CPU** when ceilings were lifted.

Those figures select the derived statement budget; they are **not** a
derived-specific product range promise:

- The 282.8 MiB result exceeds the former **256-MiB application setting**, not
  the host. Derived statements therefore use a **512-MiB per-query budget**
  (1.8× measured headroom; four concurrent callers remain bounded to 2 GiB).
- The laptop's 14.0 s wall-clock result on eight cores had approximately 2×
  run-to-run variance. We deliberately do not turn it into an operand/range
  limit and do not require representative-hardware benchmarking to release.

Peak-memory measurements justified the budget decision; wall-clock figures are
directional only. `just benchmark-derived-query-shipping-capacity` remains an
optional operator diagnostic: it records production-builder results at 1,000
series/source across the 1h/6h/24h × 2/4/8-input matrix, but it neither gates a
release nor authorizes a new capacity claim. That 2/4/8 matrix is retained as
the historical evidence behind the budget; lowering the minimum to one input
does not reopen it, because the per-input-subquery shape needs one scan and no
join at one input and is therefore strictly below the two-input cell already
measured. The 1–8-input contract in §3 continues to rely on the ordinary Query
API request limits and the bounded per-query budget.

## Composable analysis calculations

An equation may retain up to eight named analysis calculations alongside its one
through eight pinned metric inputs. Calculation slots 8–15 are stable formula
operands; metric slots remain 0–7. Analyses reference base slots, and arithmetic
references either kind. This bounded graph supports analysis-only publication and
analysis outputs combined with aggregates; saved equations and analyses are not
recursive source selectors. Limits apply to the entire definition.

Every calculation retains its operation and ordered source slots. Source filters,
offsets, pins, and canonical dimension mappings belong to the existing inputs.
Analysis sources must map exactly the same canonical dimensions (source label names
may differ); no implicit set broadcast or missing-as-zero is allowed inside an
analysis. A calculation inherits those dimensions and can broadcast only over the
outer driver's additional dimensions. Query filters reach each mapped source before
aggregation. Missing or undefined analysis results omit the arithmetic result.

Set/SLO calculations inherit series or whole-range evaluation from the query.
Trend lines require series evaluation. Correlation, slope, and threshold-time
calculations require whole-range evaluation and retain an explicit sampling interval;
there is no automatic scalar-to-series broadcast. All temporal constraints are
validated before execution. The UI exposes these requirements with the calculation.

Execution composes the existing analysis SQL core and driver-shaped arithmetic into
one bounded statement, with typed parameters and unique aggregate join keys. Per
`query-join-filter-before` and `schema-pk-filter-on-orderby`, every source is filtered
by tenant, pinned metric version, and shifted time before merging/alignment. Invalid
SLO counts and incomplete string states fail closed, including in arithmetic and
preview. Set ratios should use intersection_ratio so numerator and denominator
share Theta estimation. Sampling/ranking of equations containing analyses is
initially rejected rather than dropping completeness checks or changing fit inputs.
Each analysis adds source scans for its output and its global validity guard; the
compiler includes both in its scan count. The eight-calculation correctness test
is not a performance capacity guarantee. Existing per-query execution budgets apply.

Calculations are immutable version metadata. Reopening, source review, comparison,
preview, publication, catalog querying, and Grafana alert evaluation retain them.
Console exploration can promote a result into the formula or select it as the final
output; review always executes the saved calculation. Grafana catalog selection
queries the same definition and needs no Grafana expression. Query-time parameter
schemas and recursively referencing saved equations are separate future work.
