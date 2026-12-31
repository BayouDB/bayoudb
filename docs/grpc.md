# Publish JSON events over gRPC

The engine listens on `127.0.0.1:9090` by default. Set `BAYOU_ENGINE_GRPC_ADDR` to change it. HTTP remains on its own listener. Create an ingestion key in BayouDB and pass it as `BAYOU_API_KEY` in these examples. The SDKs default to TLS. Only disable it for a trusted local development endpoint.

With `just demo`, the launcher overrides `BAYOU_ENGINE_GRPC_ADDR` and chooses an ephemeral loopback port. Replace `127.0.0.1:9090` throughout these examples with the `grpc_addr` logged in `.demo/logs/engine.log` for the current run.

## Python 3.10+

From the repository root, run `python -m pip install ./sdks/python`. One synchronous client can serve several producer threads. Use one asynchronous client per running event loop.

```python
import os
from bayoudb import Client, BatchOptions

with Client("127.0.0.1:9090", os.environ["BAYOU_API_KEY"], tls=False,
            batching=BatchOptions(max_events=1000, linger_ms=5)) as client:
    receipts = client.publish_many([{"value": 42.5}, {"value": 12}])
    client.flush()
    print([r.result().status for r in receipts])
```

```python
import asyncio
import os
from bayoudb import AsyncClient

async def main():
    async with AsyncClient("127.0.0.1:9090", os.environ["BAYOU_API_KEY"], tls=False) as client:
        results = await client.publish_many([{"value": 42.5}, {"value": 12}])
        print([r.status for r in results])

asyncio.run(main())
```

## TypeScript on Node.js 22+

Build from the repository root with `(cd sdks/typescript && bun install --frozen-lockfile && bun run build && npm pack)`. Install the resulting tarball in your application.

```ts
import { BayouClient } from "@bayoudb/sdk";

const client = new BayouClient({
  endpoint: "127.0.0.1:9090",
  apiKey: process.env.BAYOU_API_KEY!,
  tls: false,
  batching: { maxEvents: 1000, lingerMs: 5 },
});

try {
  const results = await client.publishMany([{ value: 42.5 }, { value: 12 }]);
  console.log(results.map(r => r.status));
} finally {
  await client.close();
}
```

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
- `flush` waits for previously admitted events. `close` stops admission and drains. Both accept timeouts in seconds for Python or milliseconds for Node. A flush timeout leaves delivery running. Closing on timeout marks outstanding delivery unknown. Cleanup may settle receipts in the background after timeout. Keep the event loop running until those receipts settle. Repeated close calls share the original shutdown outcome, including any error. Queues are in memory and process termination can lose pending data.
- Configure per-RPC deadlines with `timeout` (30 seconds) or `timeoutMs` (30,000). Set `compression` to true for gzip. Use `ca_certificates` or `caCertificates` for a private PEM trust bundle.

## Delivery

`ack="committed"` waits for ClickHouse flush. Explicit `buffered` acknowledges in-memory acceptance and may lose writes later. This server setting is independent of SDK batching.

Inspect each receipt's status, batch-local index, rejection code, groups, unwritable rows and retry note. Successful statuses are `committed`, `buffered` and `nothing_to_write`. A valid event with no matching rows produces the last status. Other outcomes are `rejected`, `partial`, `failed` and `unknown`. An event can contribute to both committed and failed groups. A lost acknowledgement cannot establish whether the server wrote anything.

Python sync receipt callbacks registered before completion run on the publisher thread and must stay nonblocking. Callbacks registered after completion run immediately on the registering thread. The following safeguards apply on the publisher thread. Waiting on an unfinished receipt from a callback raises `RuntimeError`. Waiting for full queue capacity there raises `QueueFull`.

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
