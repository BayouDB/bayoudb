# Grafana chart equations

Shipped 2026-10-02: panel-owned equations with up to four pinned metric inputs,
one aggregate per input, literal set filters, arithmetic examples, shared-label
splits, compatible intervals, legend names, and explicit Apply/Enter.

`POST /api/query/v1/equation` shares the query authorization/perimeter and stored
equation SQL executor. No catalog writes or schema changes. Formula text compiles
in the plugin using the shared expression compiler; the wire carries only AST.

Durable contract: `docs/architecture/derived-metrics.md` and `docs/query-api.md`.
Usage and live acceptance: `apps/grafana-datasource/README.md`.

Validation: web and plugin typechecks, web node regressions, plugin tests/build,
query contract/service/route tests, and real Grafana 12.4.6 + Postgres/ClickHouse
acceptance, including UI authoring, dashboard save/reload, correct values,
missing/zero-denominator omissions, intervals, filters, and namespace isolation.
