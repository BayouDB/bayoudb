---
title: Ratios and equations
description: Combine aggregated inputs without averaging ratios, duplicating totals, or treating missing data as zero.
---

Use a **base metric** for work on one event (convert milliseconds to seconds). Use an **equation** for work across observations or series (divide total failures by total attempts). An equation reads existing states at query time. It neither consumes new events nor needs its own ingest backfill.

## Worked example: crash rate

The demo’s `crashed_sessions` is a numeric observation per completed session: 1 for a crash, 0 otherwise. Use its **sum** as input A and its **count** as input B. The formula is `100 * A / B`. Give both inputs the same region grouping to get a rate per region.

Suppose the first minute had one crash in ten sessions and the second had none in ninety. The two minute rates are 10% and 0%. The **entire-range** rate is 1% (one out of 100), not 5% (the mean of the two percentages). Select range mode to merge the inputs before dividing. If B is zero, there is no defined point.

## Decide where the formula belongs

| | Panel formula | Saved equation |
| --- | --- | --- |
| Ownership | Lives with one Grafana target; good for exploration | Published, named definition in a namespace; reusable across clients |
| Group alignment | First input defines the groups. Later inputs group by the same labels or a subset. | Choose a base input, name the output dimensions, and explicitly map or broadcast the other inputs. |
| Missing input | Missing data omits the point | Non-base inputs can omit or use explicit zero; choose zero only if absence really means none. |
| Query surface | `POST /api/query/v1/equation` | `POST /api/query/v1`, source kind `derived_metric` |

**Broadcast** means reuse a coarser value for each matching finer group. For example, divide distinct players by region and platform by a denominator grouped only by region. That produces each platform’s share of its own region, not its share of all players. Players active on multiple platforms can belong to several groups; the shares need not sum to 100%.

## Publish and maintain a saved equation

Select inputs from the same namespace, pin their versions, and choose an aggregation per input. Set the base input, confirm output dimensions and the matching or broadcast behavior for each additional input, then preview the formula before publishing. Group and filter a published equation by its **output dimension names**, not by an unmapped input label.

For time series, input bucket boundaries must line up: 30-second and 45-second inputs produce a minimum 90-second output. For whole-range stats there is no common time bucket to choose.

When an input gets a new version, the equation may say **needs review**. An intact old pin still answers the old question. Inspect the changed value, units, granularity, and label mappings before re-pinning and publishing. An unavailable dependency fails the request rather than silently dropping that input.
