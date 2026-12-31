**BayouDB for TypeScript** publishes JSON events from Node.js 22 or later over gRPC. Build from a BayouDB checkout with Bun 1.3.14 and install the local tarball in your application.

```sh
# From the BayouDB repository root
(cd sdks/typescript && bun install --frozen-lockfile && bun run build && npm pack)
# From your application, adjust the checkout path
npm install /path/to/bayoudb/sdks/typescript/bayoudb-sdk-0.1.0.tgz
```

Create an ingestion key for the target organization in the console. Set `BAYOU_API_KEY` to the raw key and `BAYOU_ENDPOINT` to the gRPC host and port, for example `ingest.example.com:443`. The SDK adds the Bearer prefix. Keep keys in trusted server processes and out of browser bundles.

TLS is enabled by default. For a private CA, pass a PEM `Buffer` in `caCertificates`. For a standalone engine on trusted loopback, use `BAYOU_ENDPOINT=127.0.0.1:9090` and add `tls: false` to the options below. With `just demo`, use the printed gRPC address and `BAYOU_API_KEY` instead of creating a key, and set `tls: false`. The downloadable demo's HTTP port cannot serve gRPC.

The examples send checkout events. Without a matching metric definition, expect `nothing_to_write`. To see committed rows, enable a metric that extracts `duration_ms` from checkout events before running the example.

## Publish a batch

Reuse a client and submit a bounded burst before awaiting receipts. The package includes TypeScript declarations and the wire schema.

```ts
import { BayouClient, DeliveryError, QueueFull } from "@bayoudb/sdk";

async function main() {
  const client = new BayouClient({
    endpoint: process.env.BAYOU_ENDPOINT!,
    apiKey: process.env.BAYOU_API_KEY!,
    batching: { maxEvents: 1000, lingerMs: 5 },
  });
  try {
    const events = [42.5, 17].map(duration_ms => ({
      eventName: "checkout", duration_ms,
    }));
    const pending = client.publishMany(events);
    await client.flush(10_000);
    const receipts = await pending;
    receipts.forEach((r, i) => console.log(events[i], r.status));
  } catch (error) {
    if (error instanceof QueueFull) console.error("Batch was not admitted");
    if (error instanceof DeliveryError) console.error(error.count, error.first);
    throw error;
  } finally {
    await client.close(10_000);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
```

- `publish(event)` returns a `Promise<Receipt>`. Awaiting every call before publishing the next prevents batching.
- `publishMany(events)` accepts an iterable and returns a `Promise<Receipt[]>` in input order. Admission is atomic. A serialization or capacity error leaves the entire submission out of the queue.
- `publish` and `publishMany` can throw synchronously. Catch `QueueFull` around the call itself. Reduce the chunk size or wait for capacity.
- `await client.publishWait(event)` waits for space and then delivery. Bound the number of waiting calls because their snapshots sit outside the queue. An event larger than the queue byte limit rejects with `QueueFull`.

Use JSON objects with finite numbers. Serialization snapshots each event at submission. JavaScript numbers may lose precision before serialization. Use the raw gRPC protocol with original JSON bytes when exact decimal tokens matter.

## Tune batching

Pass overrides in `batching`. Count, byte size, linger expiry or a flush seals a batch. Sending still requires a free RPC slot and a running event loop.

| Option | Default | Effect |
| --- | ---: | --- |
| `maxEvents` | 1,000 | Seal at this count, up to 10,000. Use 1 for individual sends. |
| `maxBytes` | 1 MiB | Target JSON size including array delimiters. A larger event can travel alone up to 16 MiB. |
| `lingerMs` | 5 | Start a timer on the oldest event in a batch. |
| `concurrency` | 4 | Limit simultaneous RPCs. Batches may finish out of order. |
| `queueEvents` | 20,000 | Limit outstanding events, including in-flight requests. |
| `queueBytes` | 32 MiB | Limit outstanding serialized event bytes. |

## Check delivery and shut down

The constructor defaults to `ack: "committed"` (wait for ClickHouse flush), `timeoutMs: 30000` per RPC and `compression: false`. Set `compression: true` for gzip. Explicit `ack: "buffered"` returns after in-memory acceptance and risks loss before persistence.

Inspect each receipt. `committed` and `buffered` describe successful writes. `nothing_to_write` means there were no rows to write. For `rejected`, `partial`, `failed` or `unknown`, inspect `code`, `groups`, `unwritableRows` and `retryNote`. A receipt's zero-based `index` belongs to one RPC and can restart within a bulk call. Use the returned array position to match the original input. The next covering flush or close rejects with `DeliveryError` containing `count` and `first` even when individual receipts were read. There is no automatic replay. Retrying partial or uncertain writes can duplicate data.

`await client.flush(timeoutMs)` waits for previously admitted events. `await client.close(timeoutMs)` also stops admission. Both accept optional integer milliseconds and default to unlimited. A `flush timeout` leaves delivery running and carries failures into the next drain. If the initiating close reaches its deadline, it rejects with `close timeout` and outstanding receipts settle as `unknown` in the background. Let the event loop run through cleanup. Subsequent close calls share the original outcome and can limit their own wait without cancelling the owner.
