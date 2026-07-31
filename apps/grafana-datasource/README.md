# BayouDB Grafana datasource

A Grafana datasource for BayouDB Query API v1. Requests go through Grafana's datasource proxy, which injects the `byq_` machine credential from encrypted `secureJsonData`; dashboards never receive the key.

## Build and test

From the repository root:

```sh
cd apps/grafana-datasource
bun install --frozen-lockfile
BAYOU_GRAFANA_API_URL=https://bayou.example.com bun run check
```

The reproducible build writes `dist/module.js`, `dist/plugin.json`, the logo, source map, and this README. Grafana supplies `react`, `@grafana/data`, `@grafana/runtime`, and `@grafana/ui` at runtime through its SystemJS import map, so they remain external rather than being bundled — the editor's dropdowns are Grafana's own `Combobox` and cost the bundle nothing. `plugin.json` therefore pins `grafanaDependency: ">=12.4.0"`, the version whose `Combobox` API this editor targets.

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

Each panel target selects a metric definition by name, a current/specific/all-history version, any number of aggregation functions, an optional output rollup, and label filters — all through dropdowns and toggles, with the resulting query shown as a one-line expression. Every dropdown is a `Combobox`: it filters as you type, virtualizes its menu, and carries a description under each option. The `+ function` picker stays pinned beside the row label and the selected functions sit on the row beneath it, flowing left to right. Grafana's dashboard time range supplies the Query API's half-open UTC bounds.

Picking a metric has two paths, because a dropdown menu is not a reading surface — its menu is only as wide as the longest metric name and each option's description is one ellipsized line. The dropdown is the fast path, and its option description leads with the definition's shape (`v3 · numeric · 1m · region platform`) so the part that distinguishes two similarly named metrics always reads, with the prose description trailing it. The **search button beside the metric dropdown** opens the catalog drawer: half the viewport wide, searching name *and* description, giving every definition a name line, a full wrapped description, and its shape. The drawer renders at most 200 matches and reports how many it withheld, so a catalog of thousands is searched rather than scrolled.

Every function carries its own arguments. A chip reads as that function's call and clicking the label opens its editor, so one panel charts a global `avg()` beside `max(region)` and `percentiles(0.5, 0.99; platform)` — parentheses hold grouping labels for a scalar, percentiles for `percentiles`, and both separated by `;` when a percentile function is also grouped. There is no target-wide group-by: grouping is chosen per function, keys follow the metric's declared-label order, and no keys charts one line across every series.

Choosing a metric seeds a default function — `sum`, or `approx_distinct` for a string metric — and **every chip removes, including the last one**. A target with no function selected charts nothing and says so beside the picker rather than refusing the click; applying a function restores the panel. Each option in the `+ function` menu glosses what it computes on a dimmed second line (`count()` over `How many values in the bucket`), the way the metric dropdown reads. That gloss is only readable because the picker carries a fixed width: a `Combobox` menu is `max(measured longest option label, the input's own width)` and descriptions are never measured, so short labels like `sum()` buy no room and every gloss would ellipsize. Width 30 (240px) leaves 216px of text, which is what these glosses are written to fit.

A filter is set membership: pick `in` or `not in`, then build a value set from the values discovered in the panel time range. Chosen values are removable chips and the picker offers only the ones not yet chosen; a row with no values is ignored rather than sent. The editor does not offer `not_like`, because a discovered literal containing `%` or `_` would silently widen into a wildcard — author pattern filters through the Query API or the control-plane console.

Selecting several functions charts several lines from one target: the frozen Query API takes one aggregation per request, so the target issues one bounded request per function and the function leads each frame's pinned display name (`sum v3 region=us`, `p99 v3 region=us`). Each BayouDB series — and each requested percentile — becomes its own Grafana time-series frame with labels on the numeric field.

## Runtime acceptance

With the shared database stack running, exercise the plugin through pinned Grafana 12.4.6:

```sh
just up
just test-grafana-live
```

The harness builds the plugin for an isolated control-plane fixture, force-recreates Grafana, provisions the datasource with `secureJsonData`, verifies the key is absent from Grafana's datasource JSON, and sends scalar and percentile requests through the real datasource proxy. Headless Chromium then runs **Save & test** in Grafana 12.4.6 and verifies the multi-function (`sum`, `max`) and percentile (`p50`, `p99`) frame legends in real time-series panels before the harness proves key revocation after a control-plane restart. It writes evidence to `target/benchmark-results/grafana-runtime-local.json` and stops Grafana afterward.
