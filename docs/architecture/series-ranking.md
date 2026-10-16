# Series ranking

Grafana functions may select Top/Bottom N groups after label projection. Saved
equations and chart formulas select their final output groups, never individual
inputs. Selection is fixed for the requested time range and precedes sampling
and response limits. Refreshes may select different groups.

`ranking: {direction: "top" | "bottom", limit: 1..1000,
by: "range" | "peak" | "latest", percentile?: number}` is optional on both
Query API requests. Absence means all groups. Range ranks the same aggregate
over original states across the range; equations evaluate their merged inputs
once. Peak and latest rank unsampled output buckets; latest means each group's
last present point, without filling missing values. Range stats use range only.

One group is a version plus its projected labels. For multiple percentiles,
`percentile` explicitly chooses one requested level as the score; all requested
levels of winning groups are returned together. N is groups, not percentile
lines. Ties use canonical sorted label pairs then version identity. Null and
non-finite scores are excluded. Negative values and zero are eligible.

Ranking uses one bounded ClickHouse statement. Tenant, metric, time and label
filters stay in each source scan; scoring uses the same completed output buckets
as the chart. A separate range aggregation supplies range scores. Membership
filters retain all chart points of the winning groups. Memory/time ceilings and
series/point checks remain in force on the selected results. Ranking reduces
transfer and chart work, not necessarily source scans. Sampling can re-evaluate
both scoring and chart queries because ClickHouse CTEs are expanded per use.

This observability design is derived from the existing state-merging contract
and ClickHouse's [CTE semantics](https://clickhouse.com/docs/sql-reference/statements/select/with).
Per `schema-pk-filter-on-orderby` and `query-join-filter-before`, source predicates
and pre-aggregation remain intact. Ranking needs set membership, not enrichment;
no join algorithm or index changes are justified.

Grafana exposes Limit groups (All groups/Top/Bottom), group count, and Rank by
beside grouping, only when at least one output grouping key is selected.
The label makes the purpose discoverable before opening it.
Default is All; enabling ranking selects Top/Bottom 10 by Entire range. A
multi-percentile function shows its ranking percentile explicitly. Function
chips summarize active selection so closing the editor never hides it. Formula
ranking lives beside the result controls. Invalid counts stay editable and do
not run requests. Ranking is saved in dashboard targets.
