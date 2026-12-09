---
title: Grafana panels and alerts
description: Connect Grafana to BayouDB and choose panel, stat, and alert settings that preserve metric meaning.
---

If you ran the [demo](../quickstart/), the datasource and dashboards are already provisioned. Open *Starfall Arena · Live Ops* and edit a queue-latency panel to inspect its function, grouping, and granularity.

## Connect your own Grafana

1. Use Grafana **12.4 or later**. From `apps/grafana-datasource` run `bun install --frozen-lockfile` and `bun run check` with the repository’s Go toolchain. Install the entire built `dist` directory as `<grafana-plugins-dir>/bayoudb-datasource`, keeping the backend executables executable.
2. The plugin is unsigned in this repository. For **local development only**, allow `bayoudb-datasource` via `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS` and restart Grafana. Sign the plugin for production distribution.
3. Add the **BayouDB** datasource. Configure the **web API origin** reachable from the Grafana server (loopback inside a container refers to that container) and an organization-scoped **query key**, not a producer key. Choose **Save & test** to verify namespace discovery.

## Choose what a panel measures

Select a namespace, source, version, and function. Grouping is **per function**: one target can show a global average beside a p95 split by platform. Use filters to restrict the population without adding a line per filter value.

- **Time series:** choose a compatible bucket width. A live count can look like it fell simply because the latest bucket is incomplete; enable exclusion of in-progress buckets for that dashboard.
- **Stat:** choose **Entire range (stat)** for a period total, distinct population, weighted average, or overall percentile. Do not use a Grafana reducer on finalized bucket percentiles to estimate a range percentile.
- **Top groups:** rank by **Entire range** for a merged statistic, **Peak** for the largest chart value, or **Latest** for the last present point per group. The chart keeps the same selected groups across the window.
- **Dashboard variables:** use discovered label values for filters and a grouping selector to change the split. A label filter changes which observations contribute; a grouping selector changes how they are combined.

## Alerts are evaluated without a dashboard

Create a Grafana-managed rule from a panel or under **Alerting → Alert rules**. Use fixed namespace, source, and filter selections: dashboard variables have no scheduled context. For “p95 queue wait above 2 seconds over the last five minutes,” query p95 in **Entire range** over five minutes and apply a threshold of 2. For “last completed minute above 2,” use one-minute buckets, exclude the in-progress bucket, and reduce the completed series instead. Configure Grafana’s No Data and Error policies separately; neither means queue wait was zero.

See the [datasource guide](https://github.com/BayouDB/bayoudb/blob/main/apps/grafana-datasource/README.md) for platform-specific builds, variable chaining, alert testing, and analysis panels (audience sets, SLO burn, correlation, and fitted trends).
