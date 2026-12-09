---
title: Audience, reliability, and trend analysis
description: Compare populations, compute error-budget burn, and interpret paired time-series analyses.
---

A chart formula combines finalized numbers. Some questions need more information: two distinct counts alone cannot tell you how many players belong to **both** groups. Analysis operations use the underlying metric states or aligned buckets. Explore them in the seeded Grafana dashboards, or send pinned inputs to `POST /api/query/v1/analysis`.

## Which players came back?

Choose the string metric `active_players` for both A and B. Set both to approximate distinct, no grouping, entire-range mode. Select a full UTC day as the range and offset **B** by 86,400 seconds. A represents the selected day; B represents the preceding one.

- **Intersection** estimates the number who appeared on both days.
- **Intersection / B** estimates what fraction of the earlier active population returned. A result of 0.5 means 50%.
- **Difference** is A minus B: active on the selected day but not the preceding day. Those players are not necessarily new signups.

This needs two days of collected history (the fresh demo seeds only one). A partial day compares partial windows. Use the same identifier type on both sides: an identity-domain description does not convert a session ID to a player ID. Clearing grouping matters if a player can switch regions between days.

## Is a reliability objective being met?

The Live Ops example uses `crash_free_sessions`: 1 for a crash-free session, 0 for a crashed session. Use **sum** for good (A), **count** for total (B), identical filters and grouping, and objective 0.95. Using the same metric means the numerator and denominator have the same historical coverage.

With 930 good sessions out of 1,000, compliance is 93%. The allowed bad fraction is 5%; the observed bad fraction is 7%, so burn rate is **1.4**. Budget remaining in this window is `1 − 1.4 = −0.4`. That is not a forecast of time remaining in a monthly budget. Missing traffic and zero totals do not imply 100% compliance.

## Do CPU and queue wait move together?

Use numeric inputs for CPU and queue wait, grouped on the same dimensions at a compatible bucket width. **Correlation** pairs observations in corresponding buckets; it needs at least three pairs and nonconstant inputs. A high positive coefficient describes association. It does not show that CPU caused the waits, or that simply adding capacity will fix them.

**Trend** fits one numeric input: a fitted line is returned at observed buckets, slope is in units per second, and time-to-threshold estimates time to an upper threshold. A periodic workload like the demo incident can produce a steep local slope with no long-term growth. Check the observed points beside the fit before acting on it.

## Calling the analysis endpoint

Supply each input’s numbered base version, aggregation, `groupBy`, filters, and optional fixed offset. Group names must agree across inputs. SLO and set operations can merge the entire range; trend and correlation need bucketed observations. Missing pairs and undefined results do not turn into zeros. For reusable analyses, publish a [saved equation](../equations/) rather than recreating the settings in every panel.

See the [analysis request example and operation table](https://github.com/BayouDB/bayoudb/blob/main/docs/query-api.md#analysis) for exact operation names, response units, and notices.
