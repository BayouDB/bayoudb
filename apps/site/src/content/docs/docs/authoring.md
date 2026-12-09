---
title: Descriptors and base metrics
description: Choose an index, bind a metric, and extract one observation per event or per array item.
---

A descriptor identifies a family of events. A base metric answers a measurement question about that family. Keep the two separate: many metrics can use one descriptor, and a change to a metric does not require a producer rollout.

## Example: checkout duration by region

For the [checkout batch](../producers/#send-one-batch), the intended result is a duration in milliseconds for each checkout, grouped by region.

1. In **Descriptors**, create an enabled descriptor with a **key** selector on `eventName`. Use arrival time as its timestamp: these events carry no event-time field. A key selector requires a scalar at the path and indexes its value. A **match** selector instead requires an exact typed value. Multiple selectors are ANDed; the number `1` and the string `"1"` do not match each other.
2. In **Metrics**, create an enabled base metric in your namespace named `checkout_duration_ms`. Select the descriptor and bind its `eventName` key to the string `checkout`. If you need an observed key to select, send a checkout after the descriptor is loaded and inspect the catalog.
3. Choose one row per event, numeric value `duration_ms`, event label `region` from the path `region`, and a 30-second bucket. Keep the inherited timestamp. Preview a checkout payload, then save.
4. Send a **fresh** batch after the engine polls. Query **avg** grouped by region. For just the two example events in one bucket, expect eu = 42.5 and us = 17. With no grouping, the same observations average to 29.75.

Use a binding when an indexed field chooses the family (`eventName = checkout`). Use an event filter for a condition within that family, such as `duration_ms > 100`. The latter would deliberately skip both example events. Omitting a binding schedules the definition for every value on that index.

## One row per array item

For a match with a result for each hero:

```json
{"eventName":"match_completed","region":"eu",
 "results":[{"hero":"heron","damage":12},{"hero":"gator","damage":31}]}
```

Bind to `match_completed`. Set the row source to **array**, the source expression to `results`, and the numeric value to `item.damage`. Add an **event** label named `region` from `region` and an **item** label named `hero` from `hero`. Expect two observations: 12 for eu/heron and 31 for eu/gator. Use the item’s own path for an item label, not `results[0].hero`.

Filters run once on the original event. Array values see both `event` and `item`; they do not change the event’s timestamp. An empty array yields no rows, a bad item can leave valid siblings intact, and an array over 1,024 items is rejected for that definition/event rather than truncated.

## Choose labels and time deliberately

- Keep labels to dimensions you actually group or filter by, such as region and platform. Each observed combination creates a stored series. There is no guard that makes request IDs cheap as labels. To count distinct players, extract the player ID as a **string value** instead.
- For event-time metrics, choose a field timestamp and its encoding on the descriptor. Epoch seconds and milliseconds are different policies. Decide whether a parse failure should reject the measurement or use arrival time. Multiple descriptors on an inheriting metric must agree on the whole policy; otherwise set an explicit override.
- Pick the coarsest stored bucket that still answers your finest question. Later queries can merge buckets, not split them. See [versions and archives](../history/) before changing what a published metric means.
