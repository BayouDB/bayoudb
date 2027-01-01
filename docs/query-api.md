# Query API v1

The [typed gRPC API](grpc.md#query-metrics) exposes the same operations for machine clients. Catalog entries report stored or minimum granularity. Time-series query results report the resolved bucket in HTTP `bucketSeconds` and gRPC `Header.bucket`.

`POST /api/query/v1` reads aggregate states from ClickHouse after resolving a **source** within a **namespace** in Postgres. A source is either a base `metric` — a logical definition and the versions it permits — or a `derived_metric`, whose aggregation, alignment, missing-value handling, and arithmetic are part of its published version and are performed in one bounded ClickHouse statement. Responses and errors always carry `Cache-Control: private, no-store`.

## Top / Bottom groups

Metric and equation endpoints accept optional `ranking`, for example:

```json
"ranking": { "direction": "top", "limit": 10, "by": "range" }
```

Omit it to return all groups subject to the safety limits. `direction` is `top`
or `bottom`; `limit` is an integer from 1 to 1,000; `by` is `range`, `peak`, or
`latest`. `range` merges original states over the selected window (weighted
averages, merged percentile sketches, and deduplicated distinct counts).
Equations evaluate their merged inputs once. `peak` uses the highest unsampled
chart point; `latest` uses each group's last present point. Entire-range stats
accept only `range`. Missing/undefined scores never become zero.

Selection is fixed across the requested window, after grouping and formula
arithmetic, before sampling and output limits. A group is version plus projected
labels; ties use sorted label pairs then version identity. Multiple percentiles
require `ranking.percentile` to name one requested level. All requested levels
of a winning group are returned, so `limit × number of levels` must fit
`seriesLimit`. Other queries require `limit <= seriesLimit` and omit `percentile`.

Existing memory, time, point, and series limits still apply. Ranking limits the
returned groups; it does not promise reduced scanning. See
[series ranking](architecture/series-ranking.md) for completion and execution details.

## Authentication

Use either a Better Auth browser session that resolves to an active Bayou `UserPrincipal` with a role grant containing `queries:read` for the requested namespace, or a dedicated machine bearer key. Browser metadata and query access are filtered to the principal's authorized namespaces; an explicit inaccessible namespace or definition returns 404. Machine keys have format `byq_` plus 32 random base64url bytes. Create them in the console Keys page (or `POST /api/control/query-keys` with an organization administrator session). Only their SHA-256 digest is stored in Postgres. A valid key has read-only access to all namespaces in its owning organization. Revoking it with `DELETE /api/control/query-keys` takes effect on the next request without reloading the process. Query keys are deliberately not accepted for ingestion or engine snapshot sync. OAuth access tokens issued for the hosted MCP resource are accepted only by `/api/mcp` and are never accepted by this REST API. Authentication and permission checks occur before request parsing, metadata reads, or ClickHouse/storage access.

Browser sessions and machine keys each bind one organization. Organization or namespace
IDs in a request cannot override that binding. Switching organizations rotates the
browser session; a query key keeps its original organization.

## Request

```json
{
  "namespaceId": "namespace-uuid",
  "source": {
    "kind": "metric",
    "definitionId": "logical-definition-uuid",
    "version": { "mode": "current" },
    "aggregation": { "kind": "sum" }
  },
  "from": "2027-01-15T08:00:00Z",
  "to": "2027-01-15T09:00:00Z",
  "bucketSeconds": 300,
  "groupBy": ["region"],
  "filters": [{ "label": "platform", "op": "in", "values": ["pc", "mobile"] }],
  "seriesLimit": 100,
  "pointLimit": 50000,
  "excludeInProgress": false
}
```

A derived source names no aggregation at all:

```json
{
  "namespaceId": "namespace-uuid",
  "source": {
    "kind": "derived_metric",
    "definitionId": "derived-definition-uuid",
    "version": { "mode": "current" }
  },
  "from": "2027-01-15T08:00:00Z",
  "to": "2027-01-15T09:00:00Z",
  "bucketSeconds": 300,
  "groupBy": ["region"],
  "filters": []
}
```

`source` is required and discriminated. A body that still carries a top-level `definitionId`, `version`, or `aggregation` is rejected outright rather than read as a metric source, so an unmigrated caller fails loudly instead of silently.

`namespaceId` is required and is the namespace of the logical definition being read. A missing or non-UUID `namespaceId` is a 400. Resolution then verifies in Postgres that the definition belongs to that namespace and, for a browser principal, that its role grants `queries:read` there. A valid UUID paired with an object from **another** namespace or outside the principal's authorized set returns **404**, not 403: a 403 would confirm that the definition exists somewhere the caller cannot see, and existence is exactly what a scope is supposed to hide. A `byq_` principal has all-namespace service scope. Sending the scope explicitly rather than deriving it from the definition row is what gives a later authorization check one resource identifier to test.

No namespace predicate reaches the ClickHouse SQL. Metric-version UUIDs are globally unique, so once Postgres has proved membership the analytical read already selects exactly the right rows; adding a filter ClickHouse cannot verify would only duplicate the proof.

Metric version modes are `current`, `number` (set `number` to an integer from 1 through 2,147,483,647), and `all`. One history matrix governs every surface: browser discovery and `current` resolution see only live namespaces and live logical definitions authorized by the principal, while a **numbered** resolution may reach a soft-deleted namespace or a soft-deleted definition only when both explicit IDs match and the principal has the corresponding namespace grant. An `all` grant retains explicit history access to retired namespaces; a selected grant does not authorize another namespace. Base `all` follows that explicit-history rule under its 64-version cap; derived `all` stays rejected. Selected versions must have compatible value and label types.

A derived source accepts `current` and `number` only. `all` is rejected: arithmetic across versions of a derived metric has no defined meaning. A caller-supplied `aggregation` on a derived source is also rejected — the aggregates belong to the published version, and accepting one would let a caller change what the number means.

A derived request groups and filters by the version's **canonical dimension names**, not by the source metrics' own label names. Its output bucket must be the least common multiple of every pinned input's stored granularity, or an exact multiple of it; anything finer is rejected rather than silently rounded. A dependency whose pin is *unavailable* fails the request; an intact pin on a deleted, disabled, or superseded source stays queryable, because it still names exactly the series it was pinned to.

Numeric aggregation kinds are `count`, `min`, `max`, `sum`, `avg`, `first`, `last`, `variance`, `stddev`, and `percentiles` (`values`: 1–8 finite levels strictly between 0 and 1). String definitions support `approx_distinct`, `count`, and `top_values` (limit 1–20). Percentiles are deduplicated/sorted and read from one fixed-accuracy DDSketch merge.

`variance` and `stddev` are **population** statistics over the observations in the output bucket — not sample statistics. A bucket holding one observation therefore reads `0`, not a non-finite value; sample variance is derivable as `variance × n/(n−1)` using `count`.

`first` and `last` are the bucket-opening and bucket-closing observations, ordered by the composite `(event_ts, value)`. Event timestamps are whole seconds, so ties within a bucket are routine: the **smaller** value wins a tie for `first` and the **larger** wins for `last`. This makes the answer independent of arrival order and stable across background merges, which ordering by the timestamp alone is not.

`approx_distinct` is served by a `uniqCombined` sketch at precision 14, whose error measured ≤0.7% across 10³–10⁶ distinct values. It was always documented as approximate and its request and response shapes are unchanged; the estimator behind it changed so that per-series state is bounded at 12,499 bytes instead of growing without limit.

`groupBy: []` requests a global rollup. A subset collapses full stored series by the exact projected Map. Output buckets must be no finer than every selected version and exact multiples of stored granularity.

### Chart sampling

Time-series requests may opt into `"downsample": {"method":"lttb",
"maxPointsPerSeries":1500}`. The integer budget is 1–50,000. This field works
for base metrics, saved equations, and `/api/query/v1/equation`; range requests
reject it. Omission returns the full series under the existing result limits.

Sampling selects original points after aggregation, percentile extraction,
offsets, completed-bucket filtering, and equation evaluation. It does not change
`bucketSeconds`. Each version/measurement/label group has its own budget, with
`pointLimit` additionally bounding the whole response. Small results pass through
unchanged. Large inputs may exceed `pointLimit` before sampling; only the final
display points count against that limit. Storage scan, memory, time, and byte
limits still apply.

Each opted-in series includes `sampling: {method, applied, originalPoints,
returnedPoints, requestedMaxPoints, effectiveMaxPoints}`. `applied` means points
were removed. A point with `breakBefore: true` starts a new contiguous run;
render a gap before it. Do not infer missing data from spacing between sampled
timestamps. One gap marker counts against both display budgets, but not
`returnedPoints`, which counts numeric points only. Allocation can reduce the
effective per-series budget to fit the total limit and preserve gaps/endpoints.
An insufficient budget returns 400 rather than dropping a series or gap.

LTTB output is for charts. Calculations over its selected values can differ from
calculations over the complete series. Use unsampled requests for those
calculations, or entire-range mode for statistics over original observations.
See [the sampling design](architecture/chart-sampling.md) for allocation and
execution costs.

### Entire-range stats

Set `timeMode: "range"` and omit `bucketSeconds` to return one value per
measurement, version, and label group across the whole selected range. Omitted
`timeMode` or `"series"` produces the normal time series. Other modes and a range
mode combined with `bucketSeconds` are rejected.

```json
{
  "namespaceId": "namespace-uuid",
  "source": {
    "kind": "metric",
    "definitionId": "logical-definition-uuid",
    "aggregation": { "kind": "percentiles", "values": [0.99] }
  },
  "from": "2027-01-15T08:12:00Z",
  "to": "2027-01-15T09:12:00Z",
  "timeMode": "range",
  "groupBy": []
}
```

All supported aggregates merge their stored states across the range. `avg` is
weighted by observations; `approx_distinct` deduplicates across buckets and
rolled-up labels; percentiles merge sketches before selecting a percentile.
They are never reductions of finalized bucket values. Keep `groupBy: []` for one
overall stat, or select labels for one stat per group. Multiple percentiles and
versions remain separate series. Empty reads still return `series: []`.

Each range series has exactly one point, anchored at the exact `from` timestamp.
That timestamp identifies the range, not a stored or epoch-aligned bucket. Range
boundaries still select stored `bucket_ts` values in `[from,to)`; BayouDB cannot
split stored states to recover individual observations within boundary buckets.
Normal range, authorization, and result limits apply. `excludeInProgress: true`
excludes unfinished stored buckets using each source's stored granularity and
query time **before** merging, so a live stat remains available.

Saved and ad-hoc equations accept the same mode: merge each input across the
range, align its groups, then evaluate the formula once. For example, `A / B`
with sum inputs is a ratio of range sums. Range equations need no common time
interval; ad-hoc responses omit `bucketSeconds` in this mode.

### Filters and live buckets

Filter semantics. Every filter is set membership over 1 through 50 unique `values`; an empty set is rejected.

- `in`: the key must be present and its value must be in the set;
- `not_in`: missing keys match, while present empty strings remain values;
- `not_like`: missing keys match; every value is an independent SQL LIKE pattern (`%`, `_`, and backslash escaping) and a row is kept only when it matches none of them.

Positive membership renders `hasAny` over the correlated key/value bloom expression, so `idx_label_pairs` still skips granules that hold none of the requested pairs.

All identifiers, timestamps, labels, values, and patterns are typed ClickHouse parameters. Only validated interval seconds, aggregation names, and percentile lists are rendered by trusted code.

In time-series mode, `excludeInProgress` (optional, boolean, default `false`) omits output buckets whose interval has not yet ended. A bucket `[B, B+W)` is dropped while `now < B + W`, so on a live dashboard the still-filling "current" bucket is held back rather than read as a misleading trough. Late-arriving data for already-complete buckets is unaffected; explicitly historical ranges (where `to` is in the past) see no change because no bucket is in progress. The Grafana datasource can enable this per datasource so live panels never show half-filled buckets while manual API queries keep the raw current value by default.

## Six supported shapes

Change only these fields in the base request:

```json
{"source":{"kind":"metric","definitionId":"…","aggregation":{"kind":"sum"}},"groupBy":["region","platform"]}
{"source":{"kind":"metric","definitionId":"…","aggregation":{"kind":"sum"}},"groupBy":["region"]}
{"source":{"kind":"metric","definitionId":"…","aggregation":{"kind":"avg"}},"bucketSeconds":300}
{"source":{"kind":"metric","definitionId":"…","aggregation":{"kind":"sum"}},"filters":[{"label":"region","op":"not_in","values":["eu"]}]}
{"source":{"kind":"metric","definitionId":"…","aggregation":{"kind":"percentiles","values":[0.5,0.99,0.999]}}}
{"source":{"kind":"derived_metric","definitionId":"…"},"groupBy":["region"]}
```

The range is half-open `[from,to)`, UTC only, non-empty, and at most 31 days. Server bounds are 32 projected labels, 20 filters, 1,000 series, 50,000 points, 10 seconds, 64 KiB request, and 8 MiB serialized/upstream response. A base-metric statement runs under a 256 MiB ClickHouse memory ceiling; a derived statement runs under 512 MiB with `join_use_nulls=1`, which is the documented correctness exception that keeps a missing input distinguishable from a matched numeric zero. Both spill external group-by and sort at half their ceiling.

## Response

```json
{
  "apiVersion": "v1",
  "source": {"namespaceId":"namespace-uuid","kind":"metric","definitionId":"logical-definition-uuid"},
  "from": "2027-01-15T08:00:00.000Z",
  "to": "2027-01-15T09:00:00.000Z",
  "series": [{
    "sourceVersionId": "metric-version-uuid",
    "version": 2,
    "measurement": {"kind":"aggregate","aggregation":"sum"},
    "labels": {"region":"us"},
    "points": [{"bucket":"2027-01-15T08:00:00.000Z","value":49.5}]
  }]
}
```

The echoed `source` carries the resolved `namespaceId`, so a stored result identifies its scope without a second lookup. `sourceVersionId` is the immutable version row the series came from: a metric version UUID for a base source, a derived version UUID for a derived one. `measurement` says what the numbers mean — `{"kind":"aggregate","aggregation":…}`, `{"kind":"percentile","level":…}`, or `{"kind":"derived"}`.

A percentile request returns **one scalar series per level** rather than one series of objects, so `value` is always a number and no reader branches on its type. Empty reads return `series: []`. Series, labels, and points are deterministic; non-finite values and unsafe integer counts are rejected as upstream corruption. A derived point that the formula could not produce — a missing input under the `omit` policy, or a zero denominator — is simply absent, not a fabricated zero. Errors use `{ "error": { "code", "message", "fields"? } }` and never contain ClickHouse SQL, host, credentials, or response bodies.

## Discovery

`GET /api/query/v1/metadata` has exactly three envelopes, one per question a visual client asks, and every partial or unknown parameter combination is a 400 rather than a guessed intent.

With **no parameters** it returns `{ "namespaces": NamespaceSummary[] }`, where `NamespaceSummary = { "id", "name", "isDefault" }`. Browser callers receive only namespaces authorized by their current `queries:read` grants; a `byq_` caller receives the full live deployment list. This is also how a machine caller discovers the deployment's default scope: `default` is the entry with `isDefault: true`, never a hard-coded UUID.

With **`?namespaceId=<uuid>`** it returns `{ "namespace": NamespaceSummary, "definitions": [...] }` over both catalogs of that namespace, excluding soft-deleted logical definitions. Browser callers must be authorized for that namespace; an inaccessible explicit UUID returns 404, while `byq_` has all-namespace scope. Every catalog item also carries `namespaceId`. A metric entry carries `kind: "metric"` plus its safe value-type, granularity, and label fields per version. A derived entry carries:

```json
{
  "kind": "derived_metric",
  "definitionId": "derived-definition-uuid",
  "name": "error_share",
  "description": null,
  "currentVersion": 3,
  "status": "needs_review",
  "minimumGranularitySeconds": 90,
  "dimensions": [{"id":"…","name":"region"}],
  "outputUnit": "percent",
  "formulaSummary": "100 × errors ÷ (errors + successes)",
  "dependencyIssues": [{"slot":1,"alias":"successes","issue":"superseded"}]
}
```

With **`?namespaceId=<uuid>&kind=metric|derived_metric&definitionId=<uuid>`** it returns `{ "namespace", "kind", "definitionId", "versions" }`. All three are required together: a UUID alone cannot say which catalog it belongs to, and guessing would let a derived UUID read as an empty metric history. This branch follows the numbered/`all` history rule, so it may resolve a soft-deleted namespace or logical definition when both explicit IDs match and the principal is authorized, and answers a namespace/definition mismatch or unauthorized explicit UUID with 404.

Discovery never returns formula ASTs, pinned source UUIDs, stored filter labels or values, rendered SQL, hosts, or credentials.

`status` is `current` for an enabled, issue-free definition, `needs_review` for an enabled one with any dependency issue, and `disabled` for a disabled definition whatever its pins look like. `issue` is one of `unavailable`, `deleted`, `disabled`, or `superseded`, in that precedence; an `unavailable` issue also carries `unavailableReason`, classified in the order `missing_version`, `missing_definition`, `ownership_mismatch`, `namespace_mismatch`, `missing_current_version`, `non_queryable`. `namespace_mismatch` means the pinned source belongs to another namespace, renders as `Source belongs to another namespace`, and — like every `unavailable` reason — blocks the query rather than returning partial data.

## Ad-hoc chart equations

`POST /api/query/v1/equation` executes a panel-owned equation without writing a
catalog definition. It uses the same authentication, tenant/namespace checks,
64 KiB body limit, 31-day range, result limits, and bounded ClickHouse executor
as the catalog query surface. It accepts the common time, bucket, limit, and
`excludeInProgress` fields; input selection replaces `source`. Grouping and
filters belong to individual inputs; a top-level `groupBy` is rejected.

```json
{
  "namespaceId": "11111111-1111-4111-8111-111111111111",
  "from": "2026-01-01T00:00:00Z",
  "to": "2026-01-01T01:00:00Z",
  "inputs": [
    {
      "slot": 0,
      "definitionId": "22222222-2222-4222-8222-222222222222",
      "version": { "mode": "number", "number": 1 },
      "aggregation": { "kind": "approx_distinct" },
      "groupBy": ["region"],
      "filters": []
    },
    {
      "slot": 1,
      "definitionId": "22222222-2222-4222-8222-222222222222",
      "version": { "mode": "number", "number": 1 },
      "aggregation": { "kind": "approx_distinct" },
      "groupBy": [],
      "filters": []
    }
  ],
  "formulaAst": {
    "kind": "binary", "op": "*",
    "left": {
      "kind": "binary", "op": "/",
      "left": { "kind": "input", "slot": 0 },
      "right": { "kind": "input", "slot": 1 }
    },
    "right": { "kind": "constant", "value": 100 }
  }
}
```

One through four base-metric inputs have unique slots 0–3 and explicit numbered
versions. Percentile inputs select exactly one level. The AST supports `input`,
finite `constant`, `negate` (`operand`), and `binary` (`op`, `left`, `right`), with
operators `+`, `-`, `*`, `/`, at most 64 nodes, and every configured input used.
Formula text, unknown fields, saved-equation inputs, current/all version modes,
label mappings, and missing-value overrides are rejected.

Every input must explicitly supply `groupBy` (at most 32 unique, non-empty label
names). The **first input in array order** defines the output groups, even when
slots are sparse or reordered. Later inputs group by a subset of those labels;
selected labels match by exact name and value. Each label and filter must exist
on that input's own version. A total input does not need to declare the base
input's labels.

Inputs aggregate before alignment and arithmetic. Unselected labels roll up;
`groupBy: []` produces one total per time bucket, reused for every base group.
Filters apply only to their own input, including when the filtered label is
rolled up. Missing inputs and zero denominators omit the point. The default
bucket is the least common multiple of the selected stored resolutions;
explicit widths must be multiples of it.

The example computes `A / B * 100`: unique users by region as a percentage of
the same metric's global unique population in each bucket. In Grafana, choose
**Split by → region** on A and **None · total** on B. To calculate platform
shares within each region, split A by `region, platform` and B by `region`.
The first input defines the chart groups; later inputs can match some or all of
them. Removing a base split or changing a metric preserves incompatible
selections so they can be corrected before Apply.

Unique-user totals merge distinct-count states rather than summing group
counts. Users present in multiple regions or platforms can contribute to more
than one numerator while appearing once in the denominator, so these approximate
percentages need not add up to 100%.

Responses have `apiVersion: "v1"`, `source: { kind: "inline_equation",
namespaceId }`, `from`, `to`, the effective `bucketSeconds`, and `series` containing
`labels` and `points`. They carry no catalog definition or version identity.

## Time offsets

Set `offsetSeconds: 86400` on a catalog query to read the same time window one
fixed UTC day earlier. Returned timestamps and the echoed `from`/`to` stay on the
requested timeline, so the historical and current series overlay directly.
`604800` compares with one week earlier. Omitted or zero means no shift.

Offsets are non-negative whole seconds, at most 366 days, and must be exact
multiples of each affected metric's stored resolution. They need not divide the
chart interval: timestamps shift **before** output bucketing. Shifted ranges
cannot precede the Unix epoch. The maximum window width remains 31 days.
These are fixed durations, not calendar days, months, or daylight-saving shifts.

Chart equation inputs and saved equation inputs each accept `offsetSeconds`.
For CCU change, configure the same metric and aggregate twice: A with no offset,
B with `offsetSeconds: 86400`, and the formula `A - B`. The typed AST remains:

```json
{
  "kind": "binary", "op": "-",
  "left": { "kind": "input", "slot": 0 },
  "right": { "kind": "input", "slot": 1 }
}
```

Use `timeMode: "range"` for a single comparison per label group. Each input merges
its own shifted window before arithmetic; for a closing CCU reading, select
`last` for both inputs. Missing history retains the equation's missing policy
(chart equations omit the point). Query-level offsets add to input offsets;
the combined offset obeys the same cap and resolution rules. Changing a saved
input's offset creates a new immutable equation version.

For offset series, `excludeInProgress` checks whether each input's actual source
bucket has finished, so completed historical data remains visible even when
aligned to the present. Range mode checks stored buckets before merging.

## Grafana backend adapter

`POST /api/query/v1/grafana` accepts `{ query, from, to, excludeInProgress? }`,
where `query` is the datasource's saved target and the bounds are absolute UTC
timestamps supplied by Grafana. It uses the same tenant, `queries:read`, request
size, namespace, and execution boundaries as other query endpoints. The adapter
returns `{ frames }` for the native plugin, reusing the dashboard request builders
and ordinary metric/equation services. Backend reads are unsampled and reject
dashboard variables. See [Grafana alert evaluation](architecture/grafana-alerting.md)
for frame identity and [plugin setup](../apps/grafana-datasource/README.md#grafana-alerting)
for rule authoring and runtime acceptance.

## String frequency and observation count

String metric sources also support `{"kind":"count"}` and
`{"kind":"top_values","limit":10}` (integer limit 1–20). Top values returns
one numeric series per category with
`measurement: {"kind":"top_values","value":"category"}`. Each point carries
`estimate: {"error":3,"total":1000}` alongside its estimated `value`: the
algorithm's count interval is `[value-error, value]`, and `total` is the string
observation count for that projected group/bucket. Returned categories can change
between buckets; missing membership is unknown, and `breakBefore` marks gaps.
Whole-range mode merges the original sketches before selecting categories.

Top values cannot use `ranking` or `downsample`. Ordinary response budgets apply
after category expansion. Both functions require string states collected by
storage schema v5; aggregate-only history cannot be backfilled from distinct
sketches. Incomplete history fails, including when mixed with fresh states.
Existing `approx_distinct` continues to read that history.

## Analysis

`POST /api/query/v1/analysis` uses the same credentials, namespace authorization,
request/response budgets, and private caching policy as the metric endpoint.
Example of a slope query:

```json
{
  "namespaceId": "11111111-1111-4111-8111-111111111111",
  "from": "2026-01-01T00:00:00Z",
  "to": "2026-01-01T01:00:00Z",
  "operation": { "kind": "trend", "output": "slope" },
  "inputs": [{
    "slot": 0,
    "definitionId": "22222222-2222-4222-8222-222222222222",
    "version": { "mode": "number", "number": 1 },
    "aggregation": { "kind": "avg" },
    "groupBy": ["region"],
    "filters": []
  }]
}
```

| Operation | Inputs | Outputs |
| --- | --- | --- |
| `trend` | One numeric metric, scalar aggregate or one percentile | `slope` (units/second), `line`, `time_to_threshold` (requires finite `threshold`, seconds to an upper threshold) |
| `correlation` | Two numeric metrics | Pearson correlation over paired buckets |
| `slo` | A = good, B = total, using `count` or `sum`; `objective` strictly between 0 and 1 | `compliance`, `burn_rate`, `budget_remaining` |
| `set` | Two string metrics using `approx_distinct` and the same identifiers; optional descriptive `identityDomain` alias | `union`, `intersection`, `difference` (A minus B), `jaccard` (intersection / union), `intersection_ratio` (intersection / B) |

For sets, `identityDomain` is an optional identity alias (up to 128 characters,
trimmed; blank is allowed). It is echoed in operation metadata and does not select
a field, change the calculation, or verify that the inputs use compatible IDs.

Slots are consecutive from zero. Every input pins a base version and explicitly
selects the same grouping names; each has its own filters and optional
`offsetSeconds`. `bucketSeconds` defaults to the least common multiple of stored
granularities. SLO and set requests may use `timeMode: "range"` to merge the whole
window first. Trend and correlation require bucketed inputs. Sampling, ranking,
outer filters, and an outer offset are rejected.

Whole-range set operations return one stat per selected group; use `groupBy: []`
on both inputs for a single overall stat. The same metric version can be used
twice with different filters or offsets. `intersection_ratio` returns the
fraction of B also present in A, using merged Theta states for both numerator and
denominator. Like Jaccard, it returns `percentunit` values (0.5 means 50%). A zero
denominator or absent input yields no point; disjoint observed sets yield zero.

For example, compare active players across two days by selecting the current
day's bounds, using the same player-ID metric in A and B, and setting B's
`offsetSeconds` to `86400`. Use `intersection` for the returning-player count or
`intersection_ratio` for the share of the previous day's players who returned.
The offset shifts both bounds by a fixed 24 hours. A partial-day query compares
matching partial windows; it does not automatically compare against all of
yesterday. Calendar days across daylight-saving changes need different bounds
than a fixed 24-hour shift. This measures return among active players; signup
cohort retention requires a cohort-defining reference input.

Trend needs at least three observations; correlation needs at least three paired
buckets. Constant correlation inputs, missing counterparts, and zero SLO
denominators yield no point. An upper threshold already reached by the latest
fitted value yields zero seconds; a nonpositive slope below it yields no point.
SLO rejects negative counts or good > total. Compliance is good/total; burn rate
is `(1-compliance)/(1-objective)`; budget remaining is `1-burn_rate`, the unused
fraction of the allowed error rate in this query window (it can be negative).
Set results are approximate, and the identity-domain field is the caller's
assertion that both metrics extract compatible entity IDs.

Responses identify `source.kind: "analysis"`, echo `operation`, and contain
`timeMode`, optional `bucketSeconds`/`unit`, `notices`, and `series` of
`{labels, points:[{bucket,value}]}`. Slope, threshold, correlation, and entire-range
queries return scalar frames (`timeMode: "range"`, point anchored at `from`).
Fitted lines return only observed buckets. Grafana inserts gap markers and carries
units and notices into dashboard and backend alert frames. See
[analysis semantics](architecture/query-analysis.md) for storage and design details.

## Saved equations with analysis inputs

A saved equation may expose an analysis directly or use named analysis results in
arithmetic. Read it with the ordinary `source.kind: "derived_metric"` query; no
Grafana expression or separate analysis request is required. Source versions,
filters, offsets, operation settings, and analysis dependencies are retained in
immutable equation versions.

Public catalog and version metadata optionally includes
`analysis: {timeMode?: "series" | "range", notices: string[]}`. Set and SLO
calculations accept either mode. Correlation, slope, and threshold-time equations
require `timeMode: "range"`; they retain an explicit sampling interval for the
underlying fit. Trend lines require series mode. Sampling and ranking requests
are rejected for equations containing analyses. Grafana applies Sampling Off when
selecting these catalog entries and displays their temporal requirements.

Responses may include `unit` and `notices`; the Grafana dashboard and alert paths
preserve these on numeric frames. Undefined analyses or missing counterparts omit
points; invalid SLO counts and incomplete set states fail the query. Grouping and
filters apply before state merging; an entire-range value is recalculated from
source states, never a sum or average of finalized bucket results.

Authoring drafts accept up to eight `calculations`, each with a stable `slot`
(8–15), an `alias`, an analysis `operation`, and ordered `inputSlots` referring to
base inputs (0–7). Scalar trend/correlation also require `bucketSeconds`.
`formulaAst` input nodes can reference either slot range. Every configured
calculation must be used, and every base source must be used directly or through
an analysis. Analysis sources must map the same canonical dimensions; source label
names may differ. Source review retains calculations while revalidating their pins
and mappings. Recursive analysis/saved-equation sources and query-time parameter
schemas are not part of this contract.
