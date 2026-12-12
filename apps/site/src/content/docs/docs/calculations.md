---
title: Equation and analysis API
description: Run an inline formula and an SLO analysis with curl, then compare the results on the same population and time range.
---

Use these read-only requests to check a calculation before publishing anything. Both use the demo’s `crash_free_sessions`, which records 1 for a clean session and 0 for a crash. The sum is the number of good sessions. The count is the number of completed sessions.

## Pin the source and window

Use curl, jq and a `byq_` key as in the [Query API guide](../query-api/). Set `QUERY_KEY` privately and adjust the console URL if needed. Run all three blocks in the same shell.

```sh
API=http://127.0.0.1:13100/api/query/v1
AUTH="Authorization: Bearer $QUERY_KEY"
NS=$(curl -fsS -H "$AUTH" "$API/metadata" |
  jq -er '.namespaces[] | select(.isDefault) | .id')
BASE=$(curl -fsS -H "$AUTH" "$API/metadata?namespaceId=$NS" |
  jq -ec --arg ns "$NS" '
    .definitions[] | select(.kind=="metric" and .name=="crash_free_sessions") |
    {definitionId, version:{mode:"number",number:.currentVersion},
     groupBy:["region"], filters:[]} as $input |
    (now / 60 | floor * 60) as $end |
    {namespaceId:$ns, from:($end-3600 | todateiso8601), to:($end | todateiso8601),
     timeMode:"range", inputs:[
       ($input + {slot:0, aggregation:{kind:"sum"}}),
       ($input + {slot:1, aggregation:{kind:"count"}})
     ]}')
```

`BASE` is a JSON request with one fixed hour ending on a UTC minute boundary. Each input has an explicit version number and grouping. Run `echo "$BASE" | jq .` to inspect it.

## Calculate compliance as a formula

Grafana’s formula `A / B` becomes a small expression tree on the wire. The slots refer to the inputs above. The server accepts structured arithmetic, so sending formula text here fails validation.

```sh
echo "$BASE" | jq '. + {formulaAst:{
  kind:"binary", op:"/",
  left:{kind:"input",slot:0}, right:{kind:"input",slot:1}
}}' | curl -fsS -H "$AUTH" -H 'Content-Type: application/json' \
  --data-binary @- "$API/equation" |
  jq '.series[] | {region:.labels.region, compliance:.points[0].value}'
```

Expect a fraction per reporting region. A result of `0.93` means 93% of sessions ended cleanly. To return a series, replace `timeMode:"range"` in the first block with `bucketSeconds:60` and inspect all points.

The tree supports `input`, `constant` with a finite `value`, `negate` with one `operand` and `binary` with `+`, `-`, `*` or `/`. Every configured input must occur. The first input defines the output groups. See [alignment](../alignment/) for valid subsets.

## Compare with an objective

Use the same request body with an operation in place of the expression tree. For a 95% crash-free objective, ask for error-budget burn.

```sh
echo "$BASE" | jq '. + {operation:{
  kind:"slo", output:"burn_rate", objective:0.95
}}' | curl -fsS -H "$AUTH" -H 'Content-Type: application/json' \
  --data-binary @- "$API/analysis" |
  jq '{unit, notices, regions:[.series[] | {region:.labels.region, burn:.points[0].value}]}'
```

For compliance `0.93`, the observed failure fraction is `0.07`. Dividing by the allowed `0.05` gives **1.4**. To check the first request directly, change `burn_rate` to `compliance`. A moving workload can still receive late observations between reads.

## Adapt the request

| Operation | Inputs and output |
| --- | --- |
| `slo` | Good and total with count or sum. Choose `compliance`, `burn_rate` or `budget_remaining` and an objective strictly between 0 and 1. |
| `set` | Two string populations with `approx_distinct`. Choose `union`, `intersection`, `difference`, `jaccard` or `intersection_ratio`. |
| `correlation` | Two numeric inputs. Send `{"kind":"correlation"}` and a bucket width. |
| `trend` | One numeric input. Choose `line`, `slope` or `time_to_threshold`. Only the last takes a numeric `threshold`. |

Analysis slots start at zero and are consecutive. Use identical grouping names and put filters and offsets on each input. Trend and correlation require bucketed input even when the output is a single number. Omit ranking and display sampling. [Interpret analysis results](../analysis/) or consult the [wire reference](https://github.com/BayouDB/bayoudb/blob/main/docs/query-api.md#analysis).
