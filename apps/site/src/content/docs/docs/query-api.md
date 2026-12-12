---
title: Query metrics over HTTP
description: Discover sources and run a percentile query, then choose the right time, grouping, and output semantics.
---

Send reads to the **web/control-plane origin**, not the ingest engine or ClickHouse. The following shell example uses curl, jq, and a read-only `byq_` query key created by an organization administrator under **Ingestion keys → Query keys → Create query key**. It reads the seeded demo metric `queue_seconds`, so it works even before you author your first metric.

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
WEB=http://127.0.0.1:13100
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
}' | curl -sS --fail-with-body -H "$AUTH" -H 'Content-Type: application/json' \
       --data-binary @- "$API" | jq .
```

Look under `series`: each region has a version, measurement (here, percentile level 0.95), labels, and points with a UTC `bucket` and numeric `value` in seconds. Multiple percentile levels return separate series. An empty result is `series: []`, not a zero measurement. Errors have an `error` object with a code and message; inspect it rather than treating an error as no data.

For example, this abbreviated series represents a minute in which the estimated regional p95 wait was 4.8 seconds.

```json
{
  "version": 1,
  "measurement": {"kind": "percentile", "level": 0.95},
  "labels": {"region": "eu-west"},
  "points": [{"bucket": "2026-01-01T12:00:00.000Z", "value": 4.8}]
}
```

## Change the question

| Question | Change to the request |
| --- | --- |
| p95 across all platforms and regions? | Set `groupBy: []`. The query merges distributions, not regional p95 values. |
| Only mobile matches? | Add `"filters":[{"label":"platform","op":"in","values":["mobile"]}]`. Filters apply before grouping. |
| One p95 per region over the whole hour? | Set `"timeMode":"range"` and **remove** `bucketSeconds`. Each group has one point anchored at `from`. |
| Which five regions have the highest overall p95? | Add `"ranking":{"direction":"top","limit":5,"by":"range"}`. Winners are fixed across the window. With multiple percentile levels, specify the ranking percentile. |
| A chart with fewer points but unchanged bucket width? | Add `"downsample":{"method":"lttb","maxPointsPerSeries":300}` to a series query. Respect `breakBefore` markers. Don’t use sampled points to calculate whole-range statistics. |

For a numeric source choose count, sum, min/max, weighted average, first/last, population variance/standard deviation, or percentiles. For strings use `count`, `approx_distinct`, or `top_values`. A saved equation uses `kind: "derived_metric"` and **no aggregation**: its published version defines the calculation.

## Bounds and time semantics

- The interval is UTC **[from, to)** and at most 31 days. Selection is by stored bucket timestamp: the engine cannot split an aggregate state at an arbitrary boundary. Align the range when boundary buckets matter.
- Output widths must be exact multiples of the selected stored resolutions. Use `excludeInProgress` to omit the still-filling bucket; later arrivals may still change earlier points.
- The response is bounded at 1,000 series and 50,000 points. Narrow the interval, roll up labels, filter groups, or widen buckets before raising a client limit. Ranking and chart sampling bound output; they do not guarantee a cheap scan.
- For a stable report select `{"mode":"number","number":1}` (use the actual version number). `current` follows edits. Base metrics also support compatible versions via `all`; equations do not.

For complete examples with multiple inputs, [run an equation and SLO analysis](../calculations/). The [complete v1 wire reference](https://github.com/BayouDB/bayoudb/blob/main/docs/query-api.md) includes filter operators, offsets, ranking and sampling budgets, ad-hoc equation and analysis bodies, and response examples.

## Select an aggregation

| Measurement | Use it for | What to inspect |
| --- | --- | --- |
| `count` | Volume of numeric or string observations | An array metric counts items. A filtered metric counts only the population that passed. |
| `sum`, `avg`, `min`, `max` | Numeric totals, means and extrema | Choose sum for deltas, such as requests during one tick. Summing repeated gauge readings over time changes their meaning. |
| `first`, `last` | Opening and closing readings | Event time determines order. Within a tied second, the smaller value wins for first and the larger wins for last. |
| `variance`, `stddev` | Population spread | A bucket containing one observation has zero spread. |
| `percentiles` | Approximate quantiles of a numeric distribution | Supply one to eight levels strictly between 0 and 1. Each level returns its own series. |
| `approx_distinct` | Size of a string population | Drop grouping to count a player across platforms. Adding per-platform counts can count a player twice. |
| `top_values` | Frequent categories within a string metric | Set a limit of 1–20. Each category has an estimated count, error and total. A category falling out of the result can still have observations. |

### Include and exclude label values

Each filter holds 1–50 unique values. Use `in` for a present key whose value belongs to the set. Use `not_in` to exclude listed literal values. Use `not_like` for exclusion patterns: `%` matches a sequence, `_` matches one character, and backslash escapes a pattern character. Both negative operators also admit a missing key. An explicit empty string is a present value.

### Compare with an earlier interval

Add `"offsetSeconds": 86400` to read the same window one UTC day earlier. Results appear on the requested timeline, so a dashboard can overlay the previous day directly. The offset must be a nonnegative whole number of seconds, at most 366 days and divisible by the stored resolution. A fixed 24-hour offset can differ from the same local clock hour across a daylight-saving change.

### Read a saved equation programmatically

Discover the equation in the namespace's definitions list and select its logical ID. Keep `namespaceId`, UTC bounds, and filters from the base query. Replace `source` with:

```json
{
  "kind": "derived_metric",
  "definitionId": "<equation UUID from metadata>",
  "version": {"mode": "current"}
}
```

Request `timeMode: "range"` and omit `bucketSeconds` for a period statistic. Group by the equation's output dimensions. A missing required input or zero divisor can leave a gap even when the base input has a point.

### Rank or sample a chart

For the five busiest groups over the selected period, rank a count by `range`. Use `peak` for the highest unsampled point, or `latest` for the last present point per group. With multiple percentile levels include `ranking.percentile`, for example `0.95`. All levels for the selected groups count toward the series limit.

Sampling chooses display points after evaluation. A point marked `breakBefore: true` starts a new segment. Honor this even if sampled timestamps already look irregular. Entire-range queries reject sampling. Neither ranking nor sampling is available for `top_values` or equations with embedded analyses.

### Handle failures in a client

Treat a non-success HTTP status as an error before parsing series. A missing or revoked machine key requires new credentials. For a 404, rediscover the source using the same credential and namespace. For a validation or query-budget error, inspect the returned code and fields, then change the request. Reducing the display point count can address a response limit while leaving a large storage scan expensive.
