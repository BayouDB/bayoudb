---
title: Alert on a completed measurement
description: Configure a Grafana-managed rule with a fixed population, a known time window, and explicit missing-data behavior.
---

BayouDB supplies measurements. Grafana schedules evaluations, applies thresholds, and routes notifications. The datasource backend reads through the configured organization query key, so a rule continues to run after its author signs out.

## Alert on p95 queue wait

1. Open a queue time panel in **Starfall Arena · Live Ops** and inspect its BayouDB query, or create a Grafana-managed rule under **Alerting → Alert rules**.
2. Select the namespace and `queue_seconds` with a fixed version policy. Choose **p95**, a five-minute relative time range, and **Entire range (stat)**. Set explicit filters if the rule covers one region. Leave grouping empty for one fleet-wide threshold, or group by region for separate alert instances.
3. Add a threshold **above 2**. The metric stores seconds. Preview the result and check the label set on each value. The engine merges observations before calculating the five-minute percentile.
4. Set the evaluation interval and pending period. A rule that must remain above threshold for five minutes asks a different question from a rule that evaluates one five-minute percentile.
5. Choose No Data and Error behavior and a notification policy. Verify the rule's evaluation history after saving. An empty population, an unreachable datasource, and a measured zero call for different responses.

## Evaluate the last completed bucket

For a rule about the most recent completed minute, switch to time series, request one-minute buckets, exclude the in-progress bucket, and reduce each series to its last value before applying the threshold. Choose a lookback long enough to contain a completed bucket. The last present observation can predate the last minute when traffic is sparse.

## When preview and scheduled evaluation differ

Replace dashboard variables with fixed source, group, and filter selections. Check **Save & test** on the datasource from Grafana and verify its query key still has access to the intended organization. Alert evaluations disable chart sampling, so an interval that fits a sampled chart can exceed the full-series query budget. Narrow the range, reduce grouping, or request a coarser compatible bucket.

For a ratio alert, inspect the numerator, denominator and missing-input policy in [equations](../equations/). Absence of traffic does not establish a successful service level.
