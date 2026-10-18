# Query analysis and string insights

Bayou exposes string heavy hitters through metric functions and trend, correlation,
SLO, and set operations through a bounded analysis request. Grafana and the console equation composer author these
operations and renders ordinary numeric frames; the Query API owns their meaning.

## String states

Storage schema v5 adds string observation count, `topK(20, 3, 'counts')`, and
`uniqTheta` states to `metrics`. Numeric writes leave these empty. String writes
build all three alongside the existing distinct estimator. This deliberately pays
the Theta cost for string metrics (about 41 KiB at saturation) to support arbitrary
set queries without entity IDs becoming labels. No per-definition DDL is introduced.
TopK retains at most 60 candidate values; its bytes also depend on string lengths.
Counts and heavy hitters include duplicate deliveries under the ingestion contract.

`str_analytics_complete` is a min-merged UInt8, default zero, written as one by
the new string view. Old aggregate-only history cannot reconstruct these states;
queries needing them reject incomplete contributing states, including after old and
new states merge. Unmatched inputs produce no result. Count queries retain a SQL
completeness guard through ranking/sampling and fail closed with an upstream error. Upgrades preserve existing data and never fabricate full coverage.

TopK returns up to 20 values per projected group and bucket, with estimated count,
algorithm error, and observation total. Category identity belongs to measurement
metadata, never the metric's declared labels. Missing categories are unknown, not
zero. TopK is explicitly approximate and unsuitable for fixed-category alerting.
TopK does not compose with group ranking or chart sampling in this release.

## Analysis semantics

An analysis pins one or two base metric versions. Inputs carry their own aggregate,
filters, and offset; all inputs use exactly the same declared grouping names.
Each source is tenant/version/time filtered and merged before inputs are joined.
Series analysis uses an epoch-aligned common bucket, a multiple of every input's
stored granularity. Missing counterparts are omitted, never zero-filled.

Trend uses one numeric aggregate per bucket and fits against elapsed seconds from
the query start. Slope is units/second; line returns fitted values only at observed
buckets; time to an upper threshold is seconds from the last observed bucket, zero
if the fitted value is already at or above it, and absent for a nonpositive slope
below the threshold. At least three
points are required. Correlation uses `corrStable` over at least three paired
buckets; constant series produce no result. These are bucket statistics, not
event-level inference. Analysis returns unsampled results and rejects display sampling.

SLO takes good and total observation counts, computes good/total, and optionally
burn rate `(1-good/total)/(1-objective)` or remaining budget
`1-(1-good/total)/(1-objective)`. Objective is strictly between zero and one.
Invalid counts (negative, good > total) fail; zero denominators omit the point.
Whole-range SLOs merge counts before division. Operators can author the good count
with a 0/1 extraction or a filtered numeric-count definition. Thresholds are chosen
at extraction time; percentile states cannot answer arbitrary exact threshold counts.

Set operations merge Theta states per input before union, intersection, A-minus-B,
or Jaccard. Both inputs must extract strings using the same identifiers (for example,
player IDs in both metrics). The optional `identityDomain` is a descriptive identity
alias, not a field selector or a verified compatibility assertion. It is returned as
operation metadata and does not affect computation; omitted or blank aliases are
valid. This is set membership, not ordered funnels.
Results are approximate; small intersections can have substantial relative error.

Set outputs also include `intersection_ratio`: `|A ∩ B| / |B|`, the fraction of
the reference set B also present in A. Both numerator and denominator use the
merged Theta states, with no scalar distinct-count substitution. A zero
denominator or missing counterpart produces no point; disjoint observed sets
produce zero. Like Jaccard, the ratio uses `percentunit` (a fraction, not 0–100).
The operator is generic and works in both series and whole-range modes. Whole-range
mode returns one stat per selected label group, merging each input's entire
shifted window before applying the set operation. With no grouping it returns
one stat for the selection. Input offsets are fixed durations, not calendar shifts.

## Integration and limits

The analysis endpoint uses the existing authentication-before-parse and namespace
authorization boundary. It shares the 31-day, 1,000-series, 50,000-point, 8-MiB
limits and a bounded ClickHouse statement. Grafana's Analysis mode reuses the
version/filter/grouping input editor. Saved targets run through the same builders
for dashboards and backend alerts; alerts never sample. Units and approximation
notices travel with numeric frames. Grafana uses its existing Legend field to name
analysis results and does not expose a separate identity alias control.

This design is derived from ClickHouse's documented aggregate behavior. Per
`query-mv-incremental`, stored aggregates use State/Merge; per
`schema-pk-filter-on-orderby`, source predicates retain tenant/metric/time filters.
Validation must exercise interleaved inserts, rollups, incomplete history, missing
inputs, constant series, sparse buckets, tenant isolation, and dashboard/alert parity.

## Console exploration

The equation composer exposes Trend, Correlation, SLO, and Set comparison over
explicitly selected pinned inputs. Analysis uses its own shared grouping selection
from labels present on every selected source, preserving per-input filters and
offsets. It does not reinterpret equation label renames, broadcasts, or missing-as-zero
policies. SLO uses count/sum inputs; sets require string distinct inputs. The
identity alias is optional. Invalid selections remain visible and block requests.
Series/range is available for SLO and sets; trend/correlation require buckets.
Units, approximation notices, empty results, and stale evidence remain visible.
Exploration remains client state until promoted into a named equation calculation.
Published calculations retain their operation and pinned sources and execute through
the equation planner; see [composable calculations](derived-metrics.md#composable-analysis-calculations).
