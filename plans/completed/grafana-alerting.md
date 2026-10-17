# Grafana alerting

Shipped a native Go datasource backend and an authenticated adapter using the
existing TypeScript query builders. Grafana can evaluate metric functions,
saved equations, and formulas without a browser. Evaluations are unsampled,
with distinct group/function/percentile/version labels and versioned dataplane
frame metadata. Linux amd64 and arm64 executables ship in the plugin package.

Design: [Grafana alert evaluation](../../docs/architecture/grafana-alerting.md).
Setup: [plugin README](../../apps/grafana-datasource/README.md#grafana-alerting).

Verified: plugin check (89 TypeScript tests, Go tests/vet, both binaries), web
node suite, adapter tests/lint, and production web build. Isolated Grafana 12.4.6
acceptance checks authenticated health, metric/formula/saved-equation values,
percentile identities, unsampled series, actual scheduled firing and recovery
notifications, No Data, and key revocation. Local evidence is generated at
`target/benchmark-results/grafana-alerting.json`.
