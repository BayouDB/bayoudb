# Query API v1

`POST /api/query/v1` reads aggregate states from ClickHouse after resolving the logical definition and permitted versions in Postgres. Responses and errors always carry `Cache-Control: private, no-store`.

## Authentication

Use either the administrator browser session (`queries:read`) or a dedicated machine bearer key. Machine keys have format `byq_` plus 32 random base64url bytes. Store only their lowercase SHA-256 digest in the comma-separated `BAYOU_QUERY_KEY_SHA256` deployment secret. Removing a digest revokes that key after the Next.js process configuration is reloaded. Query keys are deliberately not accepted for ingestion or engine snapshot sync.

Example provisioning:

```sh
key="byq_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
printf '%s' "$key" | shasum -a 256
# Put the digest in BAYOU_QUERY_KEY_SHA256; deliver $key once.
```

## Request

```json
{
  "definitionId": "logical-definition-uuid",
  "version": { "mode": "current" },
  "from": "2027-01-15T08:00:00Z",
  "to": "2027-01-15T09:00:00Z",
  "bucketSeconds": 300,
  "aggregation": { "kind": "sum" },
  "groupBy": ["region"],
  "filters": [{ "label": "platform", "op": "in", "values": ["pc", "mobile"] }],
  "seriesLimit": 100,
  "pointLimit": 50000,
  "excludeInProgress": false
}
```

Version modes are `current`, `number` (add a positive `number`), and `all`. Explicit version selection can reach soft-deleted history; current/all normal browsing cannot reach a deleted definition. Selected versions must have compatible value and label types.

Numeric aggregation kinds are `count`, `min`, `max`, `sum`, `avg`, and `percentiles` (`values`: 1–8 finite levels strictly between 0 and 1). String definitions support `approx_distinct` only. Percentiles are deduplicated/sorted and read from one fixed-accuracy DDSketch merge.

`groupBy: []` requests a global rollup. A subset collapses full stored series by the exact projected Map. Output buckets must be no finer than every selected version and exact multiples of stored granularity.

Filter semantics. Every filter is set membership over 1 through 50 unique `values`; an empty set is rejected.

- `in`: the key must be present and its value must be in the set;
- `not_in`: missing keys match, while present empty strings remain values;
- `not_like`: missing keys match; every value is an independent SQL LIKE pattern (`%`, `_`, and backslash escaping) and a row is kept only when it matches none of them.

Positive membership renders `hasAny` over the correlated key/value bloom expression, so `idx_label_pairs` still skips granules that hold none of the requested pairs.

All identifiers, timestamps, labels, values, and patterns are typed ClickHouse parameters. Only validated interval seconds, aggregation names, and percentile lists are rendered by trusted code.

`excludeInProgress` (optional, boolean, default `false`) omits output buckets whose interval has not yet ended. A bucket `[B, B+W)` is dropped while `now < B + W`, so on a live dashboard the still-filling "current" bucket is held back rather than read as a misleading trough. Late-arriving data for already-complete buckets is unaffected; explicitly historical ranges (where `to` is in the past) see no change because no bucket is in progress. The Grafana datasource can enable this per datasource so live panels never show half-filled buckets while manual API queries keep the raw current value by default.

## Five supported shapes

Change only these fields in the base request:

```json
{"aggregation":{"kind":"sum"},"groupBy":["region","platform"]}
{"aggregation":{"kind":"sum"},"groupBy":["region"]}
{"bucketSeconds":300,"aggregation":{"kind":"avg"}}
{"filters":[{"label":"region","op":"not_in","values":["eu"]}]}
{"aggregation":{"kind":"percentiles","values":[0.5,0.99,0.999]}}
```

The range is half-open `[from,to)`, UTC only, non-empty, and at most 31 days. Server bounds are 32 projected labels, 20 filters, 1,000 series, 50,000 points, 10 seconds, 256 MiB ClickHouse memory, 64 KiB request, and 8 MiB serialized/upstream response.

## Response

```json
{
  "apiVersion": "v1",
  "definitionId": "logical-definition-uuid",
  "from": "2027-01-15T08:00:00.000Z",
  "to": "2027-01-15T09:00:00.000Z",
  "series": [{
    "metricId": "metric-version-uuid",
    "version": 2,
    "labels": {"region":"us"},
    "points": [{"bucket":"2027-01-15T08:00:00.000Z","value":49.5}]
  }]
}
```

Percentile point values are objects keyed by canonical levels. Empty reads return `series: []`. Series, labels, and points are deterministic; non-finite values and unsafe integer counts are rejected as upstream corruption. Errors use `{ "error": { "code", "message", "fields"? } }` and never contain ClickHouse SQL, host, credentials, or response bodies.
