---
title: Publish and query over gRPC
description: Configure separate ingestion and query clients, verify delivery and stream query results.
---

Use the [Python SDK](../python/) for synchronous or asyncio producers and the [TypeScript SDK](../typescript/) for Node.js. Both reuse a channel and batch events by count, serialized size and time. Other languages can generate a client from the [versioned schema](https://github.com/BayouDB/bayoudb/blob/main/proto/bayou/ingest/v1/ingest.proto).

## Connect to the engine

The standalone engine binds a separate cleartext HTTP/2 listener at `127.0.0.1:9090`. Set `BAYOU_ENGINE_GRPC_ADDR` to change it. The development command `just demo` prints the local gRPC address on an ephemeral port (`BAYOU_INGEST_ENDPOINT`) and a ready-to-use ingestion key (`BAYOU_INGEST_KEY`). Disable TLS in the SDK for this loopback listener. The downloadable demo and Kubernetes operator expose no public gRPC route. Use [HTTP ingestion](../producers/) on the demo's published engine port.

For shared deployments, terminate TLS at a trusted HTTP/2 proxy. Preserve authorization metadata, the full RPC path and response trailers. Forward to the private listener over cleartext HTTP/2. Allow 16 MiB of JSON plus protobuf and transport framing. For a non-loopback bind, set `BAYOU_TRUSTED_TLS_PROXY=true` and restrict direct engine access to the proxy. Keep HTTP health and readiness probes on the HTTP listener.

## Send and verify a batch

1. [Create an ingestion key](../access/) and send it as `authorization: Bearer byu_…` metadata.
2. Call the unary method `/bayou.ingest.v1.IngestService/Publish`. Set `PublishRequest.json` to the UTF-8 bytes of one JSON object or an array of up to 10,000 events. The same [validation and extraction limits](../producers/) apply. Use gRPC message compression for gzip.
3. Leave `ack` unspecified for committed writes. `ACK_MODE_BUFFERED` acknowledges in-memory acceptance and risks loss before persistence.
4. Allow up to 64 MiB for the response. Check the RPC status, then inspect `delivery`, `rejected`, `groups`, `unwritable_rows` and `retry`. An OK RPC can include failed writes. Indices are zero-based within each RPC. A valid event can produce zero rows.

Invalid credentials return `UNAUTHENTICATED`, malformed JSON or options return `INVALID_ARGUMENT`, and size violations return `RESOURCE_EXHAUSTED`. An unavailable snapshot or storage dependency can return `UNAVAILABLE`. After a lost response or partial write, replay can duplicate rows or archived events. Keep the original events and receipts for reconciliation.

## Query the control plane

Run `just query-grpc` for the local query listener at `127.0.0.1:9091`.
Set `BAYOU_QUERY_GRPC_ADDR` to change its bind address. With `just demo`, use
the printed `BAYOU_QUERY_ENDPOINT` and the demo query key from
`BAYOU_DEMO_QUERY_KEY` in `.env`. Configure the SDK with a separate
`BAYOU_QUERY_KEY` (`byq_…`). Disable TLS only for local loopback. For
remote access, follow the same trusted HTTP/2 proxy setup as ingestion.

Use `QueryClient` in Python or TypeScript, or `AsyncQueryClient` in Python.
Discover definitions with the catalog, then execute a metric, equation or
analysis. Consume the finite stream through its summary and final OK status.
Discard partial results on error. The server evaluates the whole time window
before sending results. See the [query schema](https://github.com/BayouDB/bayoudb/blob/main/proto/bayou/query/v1/query.proto)
for typed requests and responses.
