---
title: Metric cookbook
description: Build a filtered duration, a per-hero measurement, and a net currency flow using the Starfall Arena demo.
---

Each recipe starts from a retained event in **Event catalog**. Select **Create Metric**, keep the **Starfall Arena events** descriptor and the indicated event-name binding, inherit its epoch-millisecond timestamp and set a 30-second bucket. Keep traffic running while you work. A preview reads examples. A saved, enabled definition collects future matching traffic after the engine loads it.

## Session minutes for new players

Select `session_ended`. In **Measurement**, choose **Expression** and **Each event**. Enter `session.duration_seconds / 60` and keep the collected type numeric. Add the event filter `player.cohort == "new"`. Add event labels `region` and `platform`. Name the metric `new_player_minutes`.

A new player's 90-second session should yield **1.5**. Try a custom example with the cohort changed to `veteran` and verify that the filter excludes it. In Grafana use **avg** for typical session length or **sum** for total minutes played. Display minutes in both cases.

## Healing per hero

Select `match_completed`. Choose **Each array item** and use `results` as the source. Set the numeric value expression to `item.healing`. Add event labels from `region` and `platform`, and an item label named `hero` from the item path `hero`. Name the metric `hero_healing`.

For this abbreviated result array, expect two observations with different hero labels:

```json
[{"hero":"heron","healing":120},{"hero":"gator","healing":0}]
```

Put the array inside a complete matching match event when testing. A recorded zero contributes to count and average. An empty array produces no healing observations. Use **sum by hero** for healing delivered and **avg by hero** for healing per result. Counting these rows measures hero results, which can exceed the number of matches.

## Currency entering and leaving the economy

Create two metrics bound to `economy_transaction`. Both read the numeric field `economy.amount` once per event, with event labels `region` and `platform`.

| Name | Event filter | Query |
| --- | --- | --- |
| `coin_sources` | `economy.direction == "source"` | Sum of currency issued |
| `coin_sinks` | `economy.direction == "sink"` | Sum of currency removed |

Use a Grafana formula with **sum** for both inputs and calculate `A - B`. If 300 coins enter and 180 leave, the net change is **+120 coins**. This measures flow during the selected interval. To infer a closing balance you would also need an opening balance. If only one input reports in a bucket, inspect the missing-data semantics before treating the difference as zero.

## Popular offers versus popular buyers

Start from `purchase_attempted` and filter with `commerce.status == "completed"`. The demo already defines two string metrics. Compare them over the same hour.

| Source | Value | Function | Question |
| --- | --- | --- | --- |
| `purchased_offers` | `commerce.offer` | Top values | Which offers sold most often? |
| `paying_players` | `player.id` | Approximate distinct | How many different buyers paid? |

A single buyer making five purchases contributes five offer observations but one distinct buyer. If you want a fixed category for an alert, use a numeric flag such as `commerce.offer == "battle_pass" ? 1 : 0` and sum it. A category can drop out of a top list even while sales continue.

## Decide what to retain

Use a numeric value for signed arithmetic or a latency distribution. Use a string value for a player identifier when you want approximate distinct players. Put fields in labels only when a future reader needs them for grouping or filtering. Query-time grouping can combine stored labels. It cannot recover an omitted field from aggregate states.

Try [Zen array transformations](../zen/) to select just the winners. See [definition authoring](../authoring/) for row and timestamp policies and [equations](../equations/) to publish a shared calculation.
