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
  "filters": [{ "label": "platform", "op": "equals", "value": "pc" }],
  "seriesLimit": 100,
  "pointLimit": 50000
}
```

Version modes are `current`, `number` (add a positive `number`), and `all`. Explicit version selection can reach soft-deleted history; current/all normal browsing cannot reach a deleted definition. Selected versions must have compatible value and label types.

Numeric aggregation kinds are `count`, `min`, `max`, `sum`, `avg`, and `percentiles` (`values`: 1–8 finite levels strictly between 0 and 1). String definitions support `approx_distinct` only. Percentiles are deduplicated/sorted and read from one fixed-accuracy DDSketch merge.

`groupBy: []` requests a global rollup. A subset collapses full stored series by the exact projected Map. Output buckets must be no finer than every selected version and exact multiples of stored granularity.

Filter semantics:

- `equals`: key must be present and exactly equal;
- `not_equals`: missing keys match, while present empty strings remain values;
- `not_like`: missing keys match; present values use SQL LIKE (`%`, `_`, and backslash escaping).

All identifiers, timestamps, labels, values, and patterns are typed ClickHouse parameters. Only validated interval seconds, aggregation names, and percentile lists are rendered by trusted code.

## Five supported shapes

Change only these fields in the base request:

```json
{"aggregation":{"kind":"sum"},"groupBy":["region","platform"]}
{"aggregation":{"kind":"sum"},"groupBy":["region"]}
{"bucketSeconds":300,"aggregation":{"kind":"avg"}}
{"filters":[{"label":"region","op":"not_equals","value":"eu"}]}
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
