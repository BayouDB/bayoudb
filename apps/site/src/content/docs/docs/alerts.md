---
title: Alert on a completed measurement
description: Configure a Grafana-managed rule with a fixed population, a known time window, and explicit missing-data behavior.
---

A five-minute queue alert should fire during the [demo incident](../query/), when mobile waits in Europe rise above 20 seconds. Use **10 seconds** as a test threshold. Check the normal range for your own service before applying this example.

BayouDB supplies measurements. Grafana schedules evaluations, applies thresholds, and routes notifications. The datasource backend reads through the configured organization query key, so a rule continues to run after its author signs out.

## Alert on p95 queue wait

1. Open a queue time panel in **Starfall Arena · Live Ops** and inspect its BayouDB query, or create a Grafana-managed rule under **Alerting → Alert rules**.
2. Select the default namespace and `queue_seconds` with a numbered version. Choose **p95**, a five-minute relative time range, and **Entire range (stat)**. Filter region to `eu-west` and platform to `mobile`. Leave grouping empty for one alert instance.
3. Add a threshold **above 10**. The metric stores seconds. Preview the result and check the label set on each value. ClickHouse merges the distributions before calculating the five-minute percentile.
4. Try a one-minute evaluation interval and a two-minute pending period. A rule that must remain above threshold for five minutes asks a different question from a rule that evaluates one five-minute percentile.
5. Choose No Data and Error behavior. For a trial, use a test notification policy. The incident lasts five minutes and repeats every 20 minutes. Check the rule’s evaluation history over a full cycle. An empty population, an unreachable datasource, and a measured zero call for different responses.

## Evaluate the last completed bucket

For a rule about the most recent completed minute, switch to time series, request one-minute buckets, exclude the in-progress bucket, and reduce each series to its last value before applying the threshold. Choose a lookback long enough to contain a completed bucket. The last present observation can predate the last minute when traffic is sparse.

## Alert on a saved calculation

For a percentage, select `crash_rate_pct` as a saved equation and choose the entire range. Use a threshold in **percentage points**, for example 10 for 10%. A compliance fraction of `0.90` on an [SLO analysis](../analysis/) uses a different scale. Group by region if you want an alert per region. Verify the labels and the scale in Preview.

## When preview and scheduled evaluation differ

Replace dashboard variables with fixed source, group, and filter selections. Check **Save & test** on the datasource from Grafana and verify its query key still has access to the intended organization. Alert evaluations disable chart sampling, so an interval that fits a sampled chart can exceed the full-series query budget. Narrow the range, reduce grouping, or request a coarser compatible bucket.

For a ratio alert, inspect the numerator, denominator and missing-input policy in [equations](../equations/). Absence of traffic does not establish a successful service level.
