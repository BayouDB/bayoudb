# Grafana templating

Implemented query variables for namespaces, metrics, saved equations, label
names, and label values, with chained discovery and a custom variable editor.
Typed substitutions cover selectors, filters, grouping, numeric formulas, and
formula legends. Multi-value, default All, and repeated-panel scopes preserve
exact label values; editor discovery preserves saved references.

Durable contract: `docs/architecture/grafana-templating.md`.
Usage: `apps/grafana-datasource/README.md` (Dashboard variables).

Validation: plugin typecheck, 68 tests, and SystemJS build pass. Grafana 12.4.6
acceptance covers real authenticated discovery and queries, cascading variables,
All, comma-containing values, repeated panels, formulas, editor selection, and
save/reload. The final runtime run also passes with the discovery race fix.

Complete. No remaining work or blockers.
