# Chart sampling — completed 2026-10-15

Grafana Max data points now drives optional API LTTB for metrics and saved/
ad-hoc equations. Targets default to Auto with an Advanced Off option. Sampling
runs after aggregation/arithmetic, preserves real gaps and endpoints, and
enforces per-series/total display budgets without silently dropping series.
Range stats, variable discovery, and previews remain unsampled. Equation bucket
completion now uses the query clock rather than the requested range end.

Design and contracts: [chart sampling](../../docs/architecture/chart-sampling.md),
[Query API](../../docs/query-api.md),
[Grafana usage](../../apps/grafana-datasource/README.md#chart-sampling).
[Production measurements](../../docs/benchmarks/chart-sampling-2026-10-15.md)
record transfer/application savings, doubled scan work, and percentile limits.

Verified: 103 query/route/prototype unit tests; 85 Grafana tests plus typecheck
and package build; web typecheck and changed-file lint; authenticated sampling,
offset, and range integration tests (536 assertions). Production benchmark:
three measured samples per successful case. No remaining work or blockers.
