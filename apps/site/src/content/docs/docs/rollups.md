---
title: How rollups work
description: Understand which observations contribute to a chart point or a whole-range statistic.
---

A rollup combines stored aggregate states over a wider time interval, fewer labels, or both. It does not retrieve the raw events or average the numbers already drawn on a chart.

## Two buckets with unequal traffic

Suppose one region stored these duration observations across two 30-second buckets:

| Start (UTC) | Number of observations | Sum of durations | Bucket average |
| --- | ---: | ---: | ---: |
| 10:00:00 | 1 | 100 ms | 100 ms |
| 10:00:30 | 9 | 90 ms | 10 ms |

At one-minute resolution, the average is **190 ÷ 10 = 19 ms**. Averaging the two displayed points would give 55 ms, giving the quiet half-minute the same weight as the busy one. The same principle applies when dropping a grouping label: a platform with more observations contributes more weight.

## Choose a query mode

| Output you need | Request choice | What is merged |
| --- | --- | --- |
| A point per minute per region | `bucketSeconds: 60`, `groupBy: ["region"]` | States in each minute and region |
| One p95 over the whole selected period | `timeMode: "range"`, no `bucketSeconds`, no groups | Distribution sketches before selecting the percentile |
| Distinct players across all platforms | String metric, `approx_distinct`, no platform grouping | Distinct states; a player on two platforms is not counted twice |

## Roll up labels independently of time

If two platforms each report ten distinct players and three people used both, the combined audience is approximately **17**, even though the two displayed counts add to 20. Remove platform from the grouping to merge the distinct states. If you want the three people in the overlap, use a [set intersection](../analysis/) over two filtered inputs.

For a distribution, keep the same rule. A combined p99 comes from merging the distributions. Two regional p99 numbers alone cannot tell you the fleet p99.

## Boundaries and missing data

A 30-second stored state cannot answer a five-second question. Choose output widths that are exact multiples of the stored width; equations must align **all** input widths. Range selection uses stored bucket timestamps in **[from, to)**. If the selection starts at 10:00:10, a 30-second state stamped 10:00:00 falls outside it, including observations measured at 10:00:20. Align the bounds when that difference matters.

Use completed buckets on live dashboards to avoid apparent drops at the right edge. Completion means the interval has ended, not that a late event can never change it. No observations is distinct from a measured value of zero.

## Rollup versus chart sampling

A wider bucket changes the measurement: one p95 per hour is not a subset of minute p95s. Chart sampling instead selects display points *after* the original calculation. Use it to draw a long series; use range mode, not a reduction of sampled points, for a period statistic. See [Query API](../query-api/) for the request options.
