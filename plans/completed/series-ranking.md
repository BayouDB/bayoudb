# Series ranking — shipped

Grafana supports per-function Top/Bottom N groups and equivalent final-result
selection for saved equations and chart formulas. Range/peak/latest scores run
in ClickHouse before sampling and response limits. Multi-percentile functions
choose an explicit score and keep all levels for selected groups together.

Durable contract: `docs/architecture/series-ranking.md`; operator usage and
runtime acceptance: `apps/grafana-datasource/README.md`.

Verified: 103 query/API tests; 89 Grafana tests plus typecheck/build; isolated
ranking integration with 1,200 candidates and 54 assertions; existing range,
offset and sampling integration suites; real Grafana keyboard controls,
invalid/custom counts, formula automatic updates, all ranking modes, percentile
selection, and save/reload. Screenshots inspected. Web typecheck and lint pass
(lint retains 42 pre-existing warnings).

No schema changes. Existing execution budgets remain; ranking can add source
scans. No remaining initiative work.
