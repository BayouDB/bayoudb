---
title: Query API
description: Discover sources and run a percentile query, then choose the right time, grouping, and output semantics.
---

Send reads to the **web/control-plane origin**, not the ingest engine or ClickHouse. The following shell example uses curl, jq, and a read-only `byq_` query key created by an organization administrator on the keys page. It reads the seeded demo metric `queue_seconds`, so it works even before you author your first metric.

## Endpoints

| Method | Path | Use |
| --- | --- | --- |
| GET | `/api/query/v1/metadata` | Discover namespaces, definitions, and versions |
| POST | `/api/query/v1` | Query a base metric or published equation |
| POST | `/api/query/v1/equation` | Evaluate a panel-owned [equation](../equations/) |
| POST | `/api/query/v1/analysis` | Run a [set, SLO, correlation, or trend analysis](../analysis/) |

## Discover the source

```sh
# Set QUERY_KEY privately before running. Use your printed console origin.
WEB=http://127.0.0.1:3100
API="$WEB/api/query/v1"
AUTH="Authorization: Bearer $QUERY_KEY"

NS=$(curl -fsS -H "$AUTH" "$API/metadata" |
  jq -er '.namespaces[] | select(.isDefault) | .id')
METRIC=$(curl -fsS -H "$AUTH" "$API/metadata?namespaceId=$NS" |
  jq -er '.definitions[] | select(.kind=="metric" and .name=="queue_seconds") | .definitionId')
```

These are the **namespace UUID** and the **logical definition UUID**; neither is the metric-version UUID stored with observations. To discover versions, request `metadata?namespaceId=…&kind=metric&definitionId=…`. Names are for discovery and display, not API identity.

## Example: p95 by region

```sh
jq -n --arg ns "$NS" --arg id "$METRIC" '{
  namespaceId: $ns,
  source: {kind: "metric", definitionId: $id, version: {mode: "current"},
           aggregation: {kind: "percentiles", values: [0.95]}},
  from: (now - 3600 | todateiso8601), to: (now | todateiso8601),
  bucketSeconds: 60, groupBy: ["region"], excludeInProgress: true
}' | curl -sS -H "$AUTH" -H 'Content-Type: application/json' \
       --data-binary @- "$API" | jq .
```

Look under `series`: each region has a version, measurement (here, percentile level 0.95), labels, and points with a UTC `bucket` and numeric `value` in seconds. Multiple percentile levels return separate series. An empty result is `series: []`, not a zero measurement. Errors have an `error` object with a code and message; inspect it rather than treating an error as no data.

## Change the question

| Question | Change to the request |
| --- | --- |
| p95 across all platforms and regions? | Set `groupBy: []`. The query merges distributions, not regional p95 values. |
| Only mobile sessions? | Add `"filters":[{"label":"platform","op":"in","values":["mobile"]}]`. Filters apply before grouping. |
| One p95 per region over the whole hour? | Set `"timeMode":"range"` and **remove** `bucketSeconds`. Each group has one point anchored at `from`. |
| Which five regions have the highest overall p95? | Add `"ranking":{"direction":"top","limit":5,"by":"range"}`. Winners are fixed across the window. With multiple percentile levels, specify the ranking percentile. |
| A chart with fewer points but unchanged bucket width? | Add `"downsample":{"method":"lttb","maxPointsPerSeries":300}` to a series query. Respect `breakBefore` markers. Don’t use sampled points to calculate whole-range statistics. |

For a numeric source choose count, sum, min/max, weighted average, first/last, population variance/standard deviation, or percentiles. For strings use `count`, `approx_distinct`, or `top_values`. A saved equation uses `kind: "derived_metric"` and **no aggregation**: its published version defines the calculation.

## Bounds and time semantics

- The interval is UTC **[from, to)** and at most 31 days. Selection is by stored bucket timestamp: the engine cannot split an aggregate state at an arbitrary boundary. Align the range when boundary buckets matter.
- Output widths must be exact multiples of the selected stored resolutions. Use `excludeInProgress` to omit the still-filling bucket; later arrivals may still change earlier points.
- The response is bounded at 1,000 series and 50,000 points. Narrow the interval, roll up labels, filter groups, or widen buckets before raising a client limit. Ranking and chart sampling bound output; they do not guarantee a cheap scan.
- For a stable report select `{"mode":"number","number":1}` (use the actual version number). `current` follows edits. Base metrics also support compatible versions via `all`; equations do not.

The [complete v1 wire reference](https://github.com/BayouDB/bayoudb/blob/main/docs/query-api.md) includes filter operators, offsets, ranking and sampling budgets, ad-hoc equation and analysis bodies, and response examples.
