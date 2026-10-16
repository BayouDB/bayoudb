# Chart sampling

Grafana's per-panel `maxDataPoints` supplies the display budget per returned
series. Bayou targets default to Sampling Auto; Off omits sampling. Stored metric
definitions and requested aggregation intervals do not change. Range queries,
variable discovery, and previews remain unsampled. Direct API callers opt in
with `downsample: {method: "lttb", maxPointsPerSeries: integer}` (1–50,000).

Optional [series ranking](series-ranking.md) selects whole groups before sampling
and its cardinality checks. Candidate groups may exceed the returned-series
limit; only deliberately selected groups enter the sampling budget.

Sampling runs after state merges, label projection, percentile extraction,
offsets, completed-bucket filtering, and equation arithmetic. Completion uses
the query clock, not the requested range end (which
may be historical or future). Offset inputs check completion in source time.
Each measurement and version is a separate series. Missing/undefined equation
values remain gaps.
Sorted points split into contiguous runs using the effective bucket width;
LTTB samples each run, retaining its endpoints. The first point after a real gap
carries `breakBefore: true`. Clients must not infer gaps between sampled points.

A single bounded statement computes run/series cardinalities and then samples.
The cardinality scalar subquery and result path each evaluate the finalized
series, so sampling can scan each metric input twice. This explicit cost avoids
fetching the full result and keeps discovery/sampling in one bounded request.
The response parser independently verifies series, point, and run bounds.
Memory/time ceilings remain unchanged; no promise of reduced scans.
The [production benchmark](../benchmarks/chart-sampling-2026-10-15.md) measures
this richer path separately from the prototype. It shows transfer/application
savings despite increased scan work; expensive percentile merges can still fail.

A common per-run budget is the smaller of the per-series allowance divided by
the largest run count and the request's total allowance divided by all runs.
One display point is reserved for each gap marker. Sparse series can leave
unused capacity; this conservative allocation guarantees both limits without
silently dropping series, gaps, or endpoints. If the budget cannot represent
every run's endpoints and gap markers, the request fails with an actionable
validation error. Series limits still fail rather than truncate.
If all original points and gap markers already fit both limits, they pass through
unchanged; a highly fragmented series cannot force needless sampling of a small
dense neighbor in an otherwise small response.

Every opted-in series reports method, original/returned point counts, requested
and effective display budgets, and whether points were removed. Grafana exposes
sampling and extra budget reductions through frame notices. Sampling can affect
Grafana reducers, transforms, expressions, stacks, and percentile bands; Off is
available for calculations requiring full/aligned points. Entire-range stats
merge original states and are not reductions of sampled points.
