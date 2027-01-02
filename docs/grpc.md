# gRPC ingestion and queries

The engine listens on `127.0.0.1:9090` by default. Set `BAYOU_ENGINE_GRPC_ADDR` to change it. HTTP remains on its own listener. Create an ingestion key in BayouDB and pass it as `BAYOU_INGEST_KEY` in these examples. The SDKs default to TLS. Only disable it for a trusted local development endpoint.

With `just demo`, the launcher overrides `BAYOU_ENGINE_GRPC_ADDR` and chooses an ephemeral loopback port. Use the printed local gRPC address as `BAYOU_INGEST_ENDPOINT` and the printed `BAYOU_INGEST_KEY` instead of creating a key in the console. Disable TLS in the SDK for this loopback listener.

## Choose a producer

| Client | Getting started |
| --- | --- |
| [Python 3.10+](../sdks/python/README.md) | Synchronous clients for producer threads and asyncio clients for event loops |
| [TypeScript on Node.js 22+](../sdks/typescript/README.md) | Promise-based publishing with typed delivery receipts |
| [Other languages](#raw-clients-and-deployment) | Generate a client from the protobuf contract |

Each SDK guide covers local installation, TLS, runnable examples, queue limits and failure handling. Set `BAYOU_INGEST_ENDPOINT` to a host and port in those examples. The [benchmark guide](benchmarks/grpc.md) compares HTTP, raw gRPC and the SDKs.

## Batching and backpressure

Reuse the client. Submit several events before waiting for receipts. Waiting for each event before submitting the next prevents batching. The SDK takes a JSON snapshot at submission. Use JSON objects and finite numbers. JavaScript numbers have the precision of the Node runtime. Send raw JSON through the protocol below if the application needs exact decimal tokens beyond that precision.

| Python | TypeScript | Default |
| --- | --- | --- |
| max_events | maxEvents | 1,000 |
| max_bytes | maxBytes | 1 MiB |
| linger_ms | lingerMs | 5 ms |
| concurrency | concurrency | 4 RPCs |
| queue_events | queueEvents | 20,000 |
| queue_bytes | queueBytes | 32 MiB |

The oldest event starts the timer. Count, JSON size including delimiters, expiry or flush seals a batch. A larger object may travel alone up to 16 MiB. Dispatch still requires an available RPC slot and a running event loop. Concurrent batches can finish in any order. Set max events to 1 for individual sends.

- `publish` returns a future or promise. Python sync bulk submission returns a list of futures. Awaiting async bulk submission returns receipts in input order.
- Queue limits cover admitted serialized events through completion. Full queues raise `QueueFull` synchronously. Bulk calls validate and reserve capacity for the whole submission before enqueueing. Keep chunks bounded.
- `publish_wait` or `publishWait` waits for capacity. Sync Python returns a future after admission. Async callers await the final receipt. Bound concurrent waiting calls in the application, as their data is outside the admitted queue.
- `flush` waits for previously admitted events. `close` stops admission and drains. Both default to an unlimited wait. Specify seconds for Python or integer milliseconds for Node. A zero timeout checks whether work has already completed. A flush timeout leaves delivery running and transfers unreported failures to the next drain. Closing on timeout marks outstanding delivery unknown. Cleanup may settle receipts in the background after timeout. Keep the event loop running until those receipts settle. Repeated close calls share the original shutdown outcome, including any error. A shorter timeout on a later caller limits only that caller’s wait. Queues are in memory and process termination can lose pending data.
- Configure per-RPC deadlines with `timeout` (30 seconds) or `timeoutMs` (30,000). Set `compression` to true for gzip. Use `ca_certificates` or `caCertificates` for a private PEM trust bundle.

## Delivery

`ack="committed"` waits for ClickHouse flush. Explicit `buffered` acknowledges in-memory acceptance and may lose writes later. This server setting is independent of SDK batching.

Inspect each receipt's status, batch-local index, rejection code, groups, unwritable rows and retry note. Successful statuses are `committed`, `buffered` and `nothing_to_write`. A valid event with no matching rows produces the last status. Other outcomes are `rejected`, `partial`, `failed` and `unknown`. An event can contribute to both committed and failed groups. A lost acknowledgement cannot establish whether the server wrote anything.

Python sync receipt callbacks registered before completion run on the publisher thread and must stay nonblocking. Callbacks registered after completion run immediately on the registering thread. On the publisher thread, calling `result()` or `exception()` on an unfinished receipt raises `RuntimeError`, as do `flush()` and `close()`. Waiting for queue capacity raises `QueueFull`. Never use `concurrent.futures.wait()` or iterate `as_completed()` on pending receipts in these callbacks. Those helpers bypass the guard and can deadlock the publisher thread.

The next flush or close covering a failed submission raises `DeliveryError` with the failure count and first failed receipt, even if you inspected receipts individually. Keep the original receipts for complete attribution. The SDK never automatically replays uncertain writes. Retrying an event can duplicate rows and inflate aggregates.

## Raw clients and deployment

Generate a client from [ingest.proto](../proto/bayou/ingest/v1/ingest.proto). Call `/bayou.ingest.v1.IngestService/Publish` with `authorization: Bearer byu_…` metadata. Put UTF-8 JSON object or array bytes in `json`. The default acknowledgement is committed. Set the receive limit to 64 MiB for large reports. The [HTTP event limits and partial failure rules](architecture/events.md) apply.

An OK RPC carries a report even if every group failed. Inspect the delivery enum and indexed details. Request-level failures use UNAUTHENTICATED for invalid keys, INVALID_ARGUMENT for malformed JSON or invalid options, RESOURCE_EXHAUSTED for limits, and UNAVAILABLE for snapshot, storage or archive availability. The status message carries the Bayou code. Archive failure precedes metric writes but retry may duplicate archived events.

Terminate TLS at a trusted HTTP/2 proxy. Preserve metadata, trailers and the full RPC path. Forward to the private engine using cleartext HTTP/2, with request limits allowing the 16 MiB JSON payload plus framing. For example, inside a TLS-enabled NGINX HTTP/2 server on the engine host:

```nginx
location = /bayou.ingest.v1.IngestService/Publish {
    client_max_body_size 17m;
    grpc_pass grpc://127.0.0.1:9090;
}
```

For a private non-loopback engine bind set `BAYOU_TRUSTED_TLS_PROXY=true` and restrict direct access to the proxy. Use the HTTP health and readiness endpoints for probes. The operator and demo do not expose a public gRPC route.

## Query metrics

Use the control plane's query listener with a dedicated read-only `byq_` key
created in Keys. Pass the host and port as `BAYOU_QUERY_ENDPOINT` and the raw
key as `BAYOU_QUERY_KEY` in the [Python](../sdks/python/README.md) and
[TypeScript](../sdks/typescript/README.md) examples. The SDKs enable TLS by
default. With `just demo`, copy the printed loopback query address and
`BAYOU_QUERY_KEY`, then turn off client TLS locally. The key is stored as
`BAYOU_DEMO_QUERY_KEY` in `.env`.

Run `just query-grpc` with the web application's database and storage
encryption configuration. It starts a separate Node process on
`BAYOU_QUERY_GRPC_ADDR` (default `127.0.0.1:9091`). The same web image runs
`node --conditions react-server --import tsx scripts/query-grpc.ts`. For
Compose, add `-f docker/compose.query.yaml` after `-f docker/compose.yaml`.
The stored ClickHouse URL must be reachable from that process. Use the
standard gRPC health service with an empty service name for process probes.

For remote access terminate TLS on a trusted HTTP/2 proxy, restrict direct
access, and set `BAYOU_TRUSTED_TLS_PROXY=true` for a private non-loopback
listener. Forward metadata and trailers, and allow responses to stream.

```nginx
location ^~ /bayou.query.v1. {
    grpc_pass grpc://127.0.0.1:9091;
}
```

Generate raw clients from [query.proto](../proto/bayou/query/v1/query.proto).
The generated Go clients live in `sdks/go/query/v1`. Run
`sdks/generate-query-go.sh` with protoc and the Go generators listed in the script
after changing the schema. Supply `authorization: Bearer byq_…` on each RPC. The credential determines
the organization and revocation applies to the next RPC. Browser sessions,
MCP tokens and ingest keys are rejected. Query semantics and limits follow
the [Query API](query-api.md), including the 64 KiB request and 8 MiB
serialized query result ceilings.
The listener admits up to four concurrent calls per database connection
(`BAYOU_QUERY_POOL_SIZE`, default 10), including queued calls and responses
still streaming. Additional calls receive `RESOURCE_EXHAUSTED`. Database
transactions end before the first response is sent.
Responses that fail to drain within 30 seconds are cancelled. Query results
must fit both the JSON and protobuf payload budgets of 8 MiB each.

- `CatalogService` lists namespaces, definitions and versions. Definitions include only the current version. Use explicit
  IDs for retired versions. Name lookups see the live catalog only.
  The 8 MiB limit applies separately to each catalog message. Descriptions
  over 64 KiB in UTF-8 are omitted with `description_omitted` set. Retrieve
  the full text via `GET /api/query/v1/metadata?namespaceId=<uuid>`.
  Normalized base metric label declarations must fit in 32 KiB of UTF-8 JSON.
  To bound catalog page memory, published derived metrics allow 256 UTF-8
  bytes per output unit and 128 characters per alias. The combined name,
  output dimensions, calculations and input aliases must fit in 32 KiB of JSON.
  Source interval edits can raise a derived metric’s minimum bucket above
  the 31-day query range. In that case both current and historical entries
  set `granularity_exceeds_range` and omit `minimum_granularity_seconds`.
- `QueryService.Query`, `QueryEquation` and `Analyze` accept one request
  and return one finite stream. An empty group list means a total. Use
  whole-second durations and UTC timestamps with millisecond precision.
- Read the header, then each series descriptor followed by its declared
  number of points in chunks of up to 2,048. Only matching summary counts
  and final OK establish success. Empty results have a header and summary.
  The server evaluates and checks the complete result before transmission.
  This preserves ranking and sampling across the full window.
- `GrafanaService.Evaluate` accepts a typed target with resolved durations
  and returns one frame per message. It uses the same unsampled evaluation
  and reserved labels as the HTTP adapter. Set the [Grafana datasource](../apps/grafana-datasource/README.md)
  option `jsonData.grpcUrl` to use it for alerts and QueryService for panels.
- Errors carry gRPC status and a Bayou code. Decode the optional
  `bayou-error-bin` trailer as `QueryError` for field violations. Discard
  partial results after cancellation, deadline expiry or failure.
