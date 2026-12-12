---
title: Write Zen expressions
description: Turn nested JSON into per-event totals, filtered item rows, rates and string populations using the Zen expression language.
---

A single match can answer two different questions. **How much damage did the winning team deal?** needs one total per match. **Which heroes dealt it?** needs a separate observation for each winner. Both start with the same JSON. The difference is where you put the calculation.

BayouDB runs [Zen expressions](https://github.com/gorules/zen) when events arrive. You can use conditions, string functions and array operations in the metric editor. For calculations across many events, such as this week’s revenue per payer, use a [query-time equation](../equations/).

## Set up a preview

In the [demo](../quickstart/), open **Event catalog → Matched → Starfall Arena events → match_completed → Create Metric**. Choose **Expression** and **Each event**. Paste this custom example into the preview. It uses the same fields as the game and a fixed time for repeatable tests.

```json
{
  "game": "starfall_arena",
  "eventName": "match_completed",
  "timestamp": 1767268805000,
  "region": "eu-west",
  "platform": "mobile",
  "match": { "mode": "ranked", "duration_seconds": 600 },
  "matchmaking": { "wait_ms": 4200 },
  "results": [
    { "hero": "nova", "won": true,  "damage": 1200, "healing": 80 },
    { "hero": "sol",  "won": false, "damage": 600,  "healing": 150 },
    { "hero": "nova", "won": true,  "damage": 900,  "healing": 0 }
  ]
}
```

Previewing is enough for this exercise. Publishing a test event would write real observations at the supplied timestamp. The [landing page](../../#product) shows a shorter version of this payload.

## Choose the right expression field

| Editor field | Names in scope | Result required |
| --- | --- | --- |
| Event filter | Fields of the original event | Boolean. False skips the entire measurement. |
| Value for **Each event** | Fields of the original event | One number or one string of the declared type |
| Source for **Each array item** | Original fields, plus `$event` | Array of objects |
| Value for **Each array item** | `event` and the selected `item` | One number or string per item |
| Event or item label | Path relative to the chosen object | A field path such as `match.mode` or `hero` |

A label is a path. To compute a new item field for a label, return an object containing that field from the array source. Inside a function like `filter`, `#` refers to the current array element. Outside the function, the array value expression uses `item`.

## Turn a threshold into a rate

Start with the numeric value `matchmaking.wait_ms / 1000`. The preview reads **4.2** seconds. Replace it with this expression to track a three-second target.

```text
matchmaking.wait_ms > 3000 ? 1 : 0
```

The condition chooses the value before `:` when true and the other value when false. This match emits **1**. Change the wait to 3000 and it emits **0**. For three waits of 4200, 3000 and 800 ms, the observations are `[1, 0, 0]`.

| Query | Result | Meaning |
| --- | ---: | --- |
| sum | 1 | Matches over the limit |
| count | 3 | Matches measured |
| avg | 0.333… | Fraction over the limit |

If you put `matchmaking.wait_ms > 3000` in the **filter**, the two fast matches disappear from the denominator. That is useful for a chart of slow waits alone. To measure the failure fraction, keep both outcomes.

## Select matches with a qualifying player

Set the **event filter** to the following condition.

```text
match.mode == "ranked" and some(results, #.healing > 0)
```

This passes when the match is ranked and at least one player healed someone. Change the mode to `casual` to see the whole match skipped. Restore `ranked`. Every player is still in `results`, including the player who healed zero. Selection of individual players happens next.

## Compute one total per match

Use **Each event**, numeric, with this **value**.

```text
sum(map(filter(results, #.won), #.damage))
```

Read from the inside out. The first two stages return arrays. Only the last produces the number you can save as a numeric measurement.

| Stage | Result on the example |
| --- | --- |
| `filter(results, #.won)` | The first and third player objects |
| `map(filter(results, #.won), #.damage)` | `[1200, 900]` |
| `sum(map(filter(results, #.won), #.damage))` | `2100` |

To collect this on all matches, clear the example healing filter and save the metric as `winning_team_damage` with event labels `region` and `platform`. The average now describes **a match**. To exclude matches without a winner, add `some(results, #.won)` to the event filter.

## Emit one value per winner

Create a second metric with **Each array item**. Use this **source**.

```text
filter(results, #.won)
```

Choose the numeric **value** `item.damage`, event label `region` from `region` and item label `hero` from `hero`. Two observations have the same labels and still count separately.

| region | hero | Damage |
| --- | --- | ---: |
| eu-west | nova | 1200 |
| eu-west | nova | 900 |

The sum remains **2100**. The average is now **1050 per winning result**. To normalize for match length, use the following item value. It can read both objects.

```text
item.damage * 60 / event.match.duration_seconds
```

Expect **120** and **90** damage per minute. Add `match.duration_seconds > 0` to the event filter before using this calculation on live data.

### Construct item fields

A source can also change the objects it emits. For example, normalize hero names and attach a combined damage and healing score.

```text
map(results, {hero: upper(#.hero), total: #.damage + #.healing})
```

Set the item label path to `hero` and the value to `item.total`. The observations are **NOVA 1280**, **SOL 750** and **NOVA 900**. The projection dropped `won`, so `item.won` is now missing. Filter before mapping if you need that field for selection.

## More expressions to try

| Goal | Expression | Result |
| --- | --- | --- |
| Count winners | `count(results, #.won)` | `2` |
| Require all entries to have damage | `all(results, #.damage > 0)` | `true` |
| Check a list of supported devices | `contains(["pc", "mobile"], platform)` | `true` |
| Recognize a regional prefix | `matches(region, "^eu-")` | `true` |
| Normalize a category | `upper(trim(region))` | `"EU-WEST"` |
| Read a nested value by index | `results[0].hero` | `"nova"` |
| Summarize within one event | `median(map(results, #.damage))` | `900` |
| Convert a numeric string explicitly | `number("42.5")` | `42.5` |

For an unusual top-level array key such as `"match-results"` use `$event["match-results"]` in the **array source**. The `$event` alias is reserved for that field. For a nested key, use `payload["score-items"]`.

## Test the edge cases

- **No winners.** With `filter(results, #.won)` as the source, an empty selection emits no item rows. With `count(results, #.won)` as the event value, it emits one measured zero.
- **Missing field or wrong type.** Test a missing value, a string containing digits and a numeric zero separately. A missing value does not measure zero. A boolean condition belongs in the filter or needs conversion to a numeric flag. Check the collected type on Review.
- **Malformed array.** A missing or null source misses the measurement. A non-array fails it. A bad item can fail independently while valid siblings emit. The engine rejects a selected array over 1,024 items for that event and definition before emitting any of its rows.
- **Production cost.** The cap applies to the returned array. A filter or transform may still traverse a much larger input. Bind the event family first, then test on realistic payload sizes.

See the [metric cookbook](../metric-recipes/) for complete recipes and [version history](../history/) before changing a live source or value expression.
