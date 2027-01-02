**BayouDB for Python** queries metrics and publishes JSON events over gRPC. Use Python 3.10 or later. Install from a BayouDB checkout with an active virtual environment.

```sh
python -m pip install ./sdks/python
```

In the console, create an ingestion key for the target organization and store the raw key in `BAYOU_INGEST_KEY`. Set `BAYOU_INGEST_ENDPOINT` to the gRPC host and port, for example `ingest.example.com:443`. The client adds the Bearer prefix. Keep the key in a trusted service.

TLS is enabled by default. For a private CA, pass PEM bytes as `ca_certificates`. For a standalone engine on trusted loopback, set `BAYOU_INGEST_ENDPOINT=127.0.0.1:9090` and add `tls=False` to the constructors below. With `just demo`, use the printed gRPC address and `BAYOU_INGEST_KEY` instead of creating a key, and set `tls=False`. The downloadable demo's HTTP port cannot serve gRPC.

The examples send checkout events. Without a matching metric definition, expect `nothing_to_write`. To see committed rows, enable a metric that extracts `duration_ms` from checkout events before running the example.

## Publish from synchronous code

Create one thread-safe `IngestClient` at service startup and pass it to your handlers. It runs gRPC on a background event loop. Each submission returns a future, so several requests can submit events before you wait for delivery. Close the client at service shutdown, not after each request.

```python
import os
from bayoudb import IngestClient


def record_checkout(client: IngestClient, *, duration_ms: float):
    return client.publish({"eventName": "checkout", "duration_ms": duration_ms})


def main():
    client = IngestClient(
        endpoint=os.environ["BAYOU_INGEST_ENDPOINT"],
        api_key=os.environ["BAYOU_INGEST_KEY"],
    )
    try:
        # Simulate two request handlers using the same client.
        first = record_checkout(client, duration_ms=42.5)
        second = record_checkout(client, duration_ms=17)
        for future in (first, second):
            print(future.result().status)
    finally:
        client.close()


if __name__ == "__main__":
    main()
```

- `publish(event)` returns a `concurrent.futures.Future[Receipt]`. Waiting with `future.result(timeout=...)` only limits that wait.
- `publish_many(events)` returns a list of futures in input order.
- `publish_wait(event)` blocks for capacity and returns a future once admitted.
- Keep callbacks short. Callbacks registered before completion run on the publisher thread. On the publisher thread, calling `result()` or `exception()` on an unfinished receipt raises `RuntimeError`, as do `flush()` and `close()`. Waiting for queue capacity raises `QueueFull`. Never use `concurrent.futures.wait()` or iterate `as_completed()` on pending receipts in these callbacks. Those helpers bypass the guard and can deadlock the publisher thread. Callbacks registered after completion run on the registering thread.

## Publish with asyncio

Create one `AsyncIngestClient` in the running event loop and reuse it for each batch the worker receives. Await the bulk result for receipts in input order. At shutdown, `await client.close()` drains pending events and reports delivery failures.

```python
import asyncio
import os
from bayoudb import AsyncIngestClient


async def main():
    client = AsyncIngestClient(
        endpoint=os.environ["BAYOU_INGEST_ENDPOINT"],
        api_key=os.environ["BAYOU_INGEST_KEY"],
    )
    try:
        # Simulate two batches arriving at the same worker.
        for durations_ms in ((42.5, 17), (31, 24.5)):
            events = [
                {"eventName": "checkout", "duration_ms": duration_ms}
                for duration_ms in durations_ms
            ]
            receipts = await client.publish_many(events)
            print([receipt.status for receipt in receipts])
    finally:
        await client.close()


if __name__ == "__main__":
    asyncio.run(main())
```

`publish(event)` returns an asyncio future immediately. `await client.publish_wait(event)` waits for capacity and then delivery. Bound the number of waiting tasks because their snapshots sit outside the queue. Await both `flush()` and `close()` on an async client.

## Tune batching and handle overload

Pass `batching=BatchOptions(...)` to either client.

| Option | Default | Effect |
| --- | ---: | --- |
| `max_events` | 1,000 | Seal at this count, up to 10,000. Use 1 for individual sends. |
| `max_bytes` | 1 MiB | Target JSON batch size including array delimiters, up to 16 MiB. |
| `linger_ms` | 5 | Start a timer on the oldest event in a batch. |
| `concurrency` | 4 | Limit simultaneous RPCs. Batches may finish out of order. |
| `queue_events` | 20,000 | Limit outstanding events, including in-flight requests. |
| `queue_bytes` | 32 MiB | Limit outstanding serialized event bytes. |

Use dictionaries with JSON values and finite numbers. Events are serialized at submission. An event larger than the batch target can travel alone up to 16 MiB. A bulk call checks serialization and capacity for the entire submission before admission. If `publish` or `publish_many` raises `QueueFull`, none of that submission entered the queue. Reduce the chunk size or wait for capacity. An event larger than the queue byte limit cannot enter even with `publish_wait`.

## Check delivery and shut down

The constructor defaults to `ack="committed"` (wait for ClickHouse flush), `timeout=30` seconds per RPC and `compression=False`. Enable gzip with `compression=True`. Explicit `ack="buffered"` returns after in-memory acceptance and risks loss before persistence.

Inspect each receipt. `committed` and `buffered` describe successful writes. `nothing_to_write` means there were no rows to write. For `rejected`, `partial`, `failed` or `unknown`, inspect `code`, `groups`, `unwritable_rows` and `retry_note`. The zero-based `index` belongs to one RPC and can restart within a bulk call. Retain input order for attribution. The next covering flush or close raises `DeliveryError` with `count` and `first` even when individual receipts were read. There is no automatic replay. Retrying partial or uncertain writes can duplicate data.

`flush(timeout=...)` seals the current batch and waits for previously admitted events. `close(timeout=...)` also stops admission. Budgets are in seconds and default to unlimited. Catch `asyncio.TimeoutError` for either client’s flush and close timeouts, including concurrent close waits on Python 3.10. A flush timeout leaves delivery running and carries failures into the next drain. If the initiating close times out, outstanding receipts settle as `unknown` in the background. Keep the process and event loop alive for cleanup. Later close calls share the original outcome and can limit their own wait. Context managers call close without a deadline, so use explicit lifecycle management when shutdown must be time-bounded.

## Query metrics

Use a separate control-plane endpoint and query key. Replace the example metric
and label names with yours. Use timezone-aware datetimes for absolute windows.

```python
import os
from datetime import timedelta
from bayoudb import QueryClient, label, last

with QueryClient(os.environ["BAYOU_QUERY_ENDPOINT"], os.environ["BAYOU_QUERY_KEY"]) as client:
    default = next(n for n in client.list_namespaces() if n.is_default)
    ns = client.namespace_by_id(default.id)
    query = (ns.metric("request_duration").percentiles(.50, .95, .99)
             .where(label("region").is_in("us", "eu")).group_by("service")
             .during(last(hours=6)).bucket(timedelta(minutes=5))
             .top(10, by="peak", percentile=.99).sample(max_points=500))
    for series in client.stream(query):
        print(series.labels, series.measurement, series.points)

    errors = ns.metric("errors").version(2).sum()
    requests = ns.metric("requests").version(3).sum()
    rate = ns.equation(100 * errors / requests).during(last(hours=1)).range()
    result = client.execute(rate)
    print(result.header, result.series)
```

Pass multiple predicates as separate arguments, for example
`.where(label("region") == "eu", label("service") != "test")`.
Python's `and` and `or` operators cannot combine query predicates.

Use `AsyncQueryClient` with `async with`, `await client.execute(query)` or
`async for series in client.stream(query)`. Use `chunks` for raw events.
Consume the iterator to completion to verify success. Close abandoned iterators
with `close()` or `aclose()`. `QueryError` exposes status, code and fields.

Discover catalogs with `list_definitions(namespace_id)` and
`list_versions(namespace_id, definition_id, kind)`. Name lookups through
`namespace`, `metric` and `derived` are cached until `refresh()`. Use
`metric_by_id` and `derived_by_id` for direct references. Inputs to
`equation`, `trend`, `correlation`, `slo` and `set` require numbered versions.
The first equation input drives grouping. Pass `order=(requests, errors)`
to override expression traversal order.

### Notebook views

Install `bayoudb[notebook]` for marimo, Altair and pandas. In marimo, leave
the result as the final expression of a cell.

```python
from datetime import timedelta

query = ns.metric("queue_seconds").percentiles(.99).group_by("region")
client.execute(query.during(last(hours=1)).bucket(timedelta(seconds=30)))
```

Time series show a chart with hover details. Small results include a
downloadable table. For larger results open it explicitly with `result.table()`.
Use `result.with_unit("Seconds")` to supply a missing display unit. Whole
windows show a table or a stat for a single ungrouped value. Empty results
show a hint. To customize the view, save the result as `result` and use
`result.plot()` for an Altair chart, `result.table()` for a marimo table or
`result.to_dataframe()` for pandas. Each point has a UTC `time`, `value`,
`measurement`, `version`, a unique series name in `series`, a `segment` for
gaps, and one `label_*` column per dimension. Estimates include `error` and
`total`. These views use the materialized result without another network call.
