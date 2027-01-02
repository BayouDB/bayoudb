# Grafana alert evaluation

Grafana owns rule scheduling, reduction/threshold expressions, pending periods,
No Data/Error policy, and notification routing. BayouDB supplies query results;
it does not store or schedule alert rules.

The datasource includes a Go backend using Grafana's plugin SDK. Grafana calls
`QueryData` with the saved Bayou target and an absolute evaluation time range,
without a browser session. The backend reads the API origin from `jsonData` and
the machine query key from encrypted `secureJsonData`. When `jsonData.grpcUrl` is set, the backend
translates the active saved target into a typed `GrafanaService.Evaluate`
request. Otherwise it calls `POST /api/query/v1/grafana`. Both use the same
unsampled adapter. Health checks verify HTTP discovery and, when configured,
the authenticated gRPC namespace stream. Redirects are refused and requests have a bounded timeout;
credentials and raw transport errors never appear in query results.

Dashboard queries keep browser-side template resolution and sampling. In gRPC
mode they send protobuf JSON to fixed Grafana datasource resource paths. The
backend calls QueryService on the instance's shared channel and returns events
only after checking stream order, counts, summary and final status. The browser
maps these into the existing chart frames. Catalog browsing stays on HTTP for
full version histories. Failed RPCs never trigger an HTTP retry.

The adapter reuses the plugin's TypeScript request builders and frame mapping,
then the ordinary validated query/equation/analysis services. This keeps metric functions,
saved equations, chart formulas, analyses, offsets, grouping, and version selection on the
same contract as dashboards, without a second formula compiler in Go. Tenant
resolution, authorization before body parsing, namespace permission checks, and
existing request/query/response budgets apply. A target has at most eleven metric
functions and the combined result retains the 1,000-series/50,000-point limits.
No internal loopback HTTP calls or forwarded browser cookies are involved.
Next.js pins its bundler and file-tracing roots to `apps/` so the web build can
include these pure modules from the sibling datasource package.

Backend evaluations always disable chart sampling. Over-budget results fail
explicitly; Grafana's reduction must see the full series. Entire-range mode
merges stored aggregate states in BayouDB before returning a scalar. Series mode
returns time series for Grafana Reduce and Threshold expressions. The native
backend declares `numeric-multi` metadata for range stats and `timeseries-multi`
for series, both at dataplane version 0.1; Grafana expressions require this distinction for scalar frames. Missing data
returns no frames, never zero. Query errors remain errors, never No Data.

Each numeric field retains metric labels and receives reserved identity labels
`bayou_function` (function index), `bayou_measurement` (sum, percentile:0.99, value, etc.), and
`bayou_version` (version number for catalog sources). These distinguish multiple
functions, percentile levels, versions, and projections within one target.
For percentiles, match `percentile:<level>` using the exact numeric level in its shortest JavaScript string form. For example, the display name `p99` corresponds to the label `percentile:0.99`.
TopK additionally carries the extracted category in `bayou_category`; source labels
using that name are rejected for TopK. Category membership can change, so fixed
category count metrics are preferable for stable alert identities.
Metric labels colliding with these names are rejected explicitly rather than
overwritten. The same identity is stable across evaluations of a saved target.

Alert rules require explicit values. Dashboard variables have no selection in
Grafana's scheduler and are rejected in active query fields, including formula
inputs. Inactive editor drafts and unused range-mode intervals are ignored.
Dashboards keep using browser interpolation and the existing proxy path.

Analysis response mode determines frame shape: slope, time to threshold, and
correlation are scalars even though they read bucketed inputs. SLO and set outputs
can be series or entire-range scalars. The native backend preserves units,
approximation notices, and estimate metadata alongside dataplane metadata.
See [query analysis](query-analysis.md) for missing-data and mathematical semantics.
