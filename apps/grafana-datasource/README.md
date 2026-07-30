# BayouDB Grafana datasource

A Grafana datasource for BayouDB Query API v1. Requests go through Grafana's datasource proxy, which injects the `byq_` machine credential from encrypted `secureJsonData`; dashboards never receive the key.

## Build and test

From the repository root:

```sh
cd apps/grafana-datasource
bun install --frozen-lockfile
BAYOU_GRAFANA_API_URL=https://bayou.example.com bun run check
```

The reproducible build writes `dist/module.js`, `dist/plugin.json`, the logo, source map, and this README. Grafana supplies `react`, `@grafana/data`, and `@grafana/runtime` at runtime, so they remain external rather than being bundled.

The generated `plugin.json` appends the bundle's SHA-256 digest to `info.version` as semver build metadata (`0.1.0+9565fd7471ec`). Grafana busts its plugin-module cache with `module.js?_cache=<info.version>` and serves that asset with `Cache-Control: max-age=3600`, so a fixed version keeps loading a stale editor after a rebuild. The digest makes the URL change exactly when the bundle changes, and identical input still yields an identical version.

## Install for local Grafana

1. Build the plugin.
2. Copy or mount `apps/grafana-datasource/dist` as `<grafana-plugins-dir>/bayoudb-datasource`.
3. This repository does not sign release artifacts. For local development only, set `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=bayoudb-datasource`, then restart Grafana. Sign the plugin before production distribution.
4. Build with `BAYOU_GRAFANA_API_URL` set to the administrator-approved HTTPS control-plane origin. The build rejects HTTP, credentials, paths, queries, and fragments. The origin is compiled into the proxy route and cannot be changed by datasource editors or Grafana API writes; rebuilding for another origin requires reprovisioning credentials.
5. Add a **BayouDB** datasource and configure:
   - **Health-check numeric definition UUID**: an existing non-deleted numeric definition;
   - **Query key**: a distinct `byq_` credential whose SHA-256 digest is in `BAYOU_QUERY_KEY_SHA256` on the control plane.
6. Choose **Save & test**. The health check performs a bounded five-minute `count` query through the same API and credential used by panels.

Each panel target selects a metric definition by name, a current/specific/all-history version, one or more aggregation functions, an optional output rollup, and label filters — all through selects and toggles, with the resulting query shown as a one-line expression. The `+ function` picker stays pinned beside the row label and the selection grows rightward from it. The metric dropdown's last entry opens a metric explorer that searches the discovered catalog by name and description. Grafana's dashboard time range supplies the Query API's half-open UTC bounds.

Every function carries its own arguments. A chip reads as that function's call and clicking the label opens its editor, so one panel charts a global `avg()` beside `max(region)` and `percentiles(0.5, 0.99; platform)` — parentheses hold grouping labels for a scalar, percentiles for `percentiles`, and both separated by `;` when a percentile function is also grouped. There is no target-wide group-by: grouping is chosen per function, keys follow the metric's declared-label order, and no keys charts one line across every series.

A filter is set membership: pick `in` or `not in`, then build a value set from the values discovered in the panel time range. Chosen values are removable chips and the picker offers only the ones not yet chosen; a row with no values is ignored rather than sent. The editor does not offer `not_like`, because a discovered literal containing `%` or `_` would silently widen into a wildcard — author pattern filters through the Query API or the control-plane console.

Selecting several functions charts several lines from one target: the frozen Query API takes one aggregation per request, so the target issues one bounded request per function and the function leads each frame's pinned display name (`sum v3 region=us`, `p99 v3 region=us`). Each BayouDB series — and each requested percentile — becomes its own Grafana time-series frame with labels on the numeric field.

## Runtime acceptance

With the shared database stack running, exercise the plugin through pinned Grafana 12.4.6:

```sh
just up
just test-grafana-live
```

The harness builds the plugin for an isolated control-plane fixture, force-recreates Grafana, provisions the datasource with `secureJsonData`, verifies the key is absent from Grafana's datasource JSON, and sends scalar and percentile requests through the real datasource proxy. Headless Chromium then runs **Save & test** in Grafana 12.4.6 and verifies the multi-function (`sum`, `max`) and percentile (`p50`, `p99`) frame legends in real time-series panels before the harness proves key revocation after a control-plane restart. It writes evidence to `target/benchmark-results/grafana-runtime-local.json` and stops Grafana afterward.
