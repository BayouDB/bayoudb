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

## Install for local Grafana

1. Build the plugin.
2. Copy or mount `apps/grafana-datasource/dist` as `<grafana-plugins-dir>/bayoudb-datasource`.
3. This repository does not sign release artifacts. For local development only, set `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=bayoudb-datasource`, then restart Grafana. Sign the plugin before production distribution.
4. Build with `BAYOU_GRAFANA_API_URL` set to the administrator-approved HTTPS control-plane origin. The build rejects HTTP, credentials, paths, queries, and fragments. The origin is compiled into the proxy route and cannot be changed by datasource editors or Grafana API writes; rebuilding for another origin requires reprovisioning credentials.
5. Add a **BayouDB** datasource and configure:
   - **Health-check numeric definition UUID**: an existing non-deleted numeric definition;
   - **Query key**: a distinct `byq_` credential whose SHA-256 digest is in `BAYOU_QUERY_KEY_SHA256` on the control plane.
6. Choose **Save & test**. The health check performs a bounded five-minute `count` query through the same API and credential used by panels.

Each panel target selects a logical definition UUID, current/specific/all-history version mode, aggregation, optional output bucket, comma-separated label projection, percentile list, and JSON label-filter array. Grafana's dashboard time range supplies the Query API's half-open UTC bounds. The datasource maps each BayouDB series—and each requested percentile—to a Grafana time-series frame with labels on its numeric field.

## Runtime acceptance

With the shared database stack running, exercise the plugin through pinned Grafana 12.4.6:

```sh
just up
just test-grafana-live
```

The harness builds the plugin for an isolated control-plane fixture, force-recreates Grafana, provisions the datasource with `secureJsonData`, verifies the key is absent from Grafana's datasource JSON, and sends scalar and percentile requests through the real datasource proxy. Headless Chromium then runs **Save & test** in Grafana 12.4.6 and verifies scalar plus p50/p99 frame legends in real time-series panels before the harness proves key revocation after a control-plane restart. It writes evidence to `target/benchmark-results/grafana-runtime-local.json` and stops Grafana afterward.
