# Grafana equation input grouping

Implemented explicit per-input `groupBy` in the chart-equation API and Grafana
editor. The first array input defines the result groups; later inputs select
subsets or a total. Existing stored-equation alignment merges aggregate states
at each input's grain and broadcasts coarser values. Invalid selections remain
visible and block Apply. All in-repository callers use the new contract.

Durable behavior: `docs/architecture/derived-metrics.md` and `docs/query-api.md`.

Validation: 89 Query API tests, 50 Grafana tests, both TypeScript checks, targeted
web ESLint, and plugin build passed. Live ClickHouse/Grafana acceptance confirmed
30/20/50 regional shares, partial totals with overlapping platform users,
independent buckets, input-local filters, missing/zero denominators, and editor
save/reload. The rendered editor was visually checked. No remaining work.
