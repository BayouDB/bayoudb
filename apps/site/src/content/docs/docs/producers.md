---
title: Send a batch of JSON events
description: Authenticate a JSON producer, send a batch, and distinguish validation from delivery.
---

A producer can send JSON objects without registering a schema. For your first request, use the **engine** origin and an ingestion key for the organization that owns the events. In the console choose **Ingestion keys → Create key**, name the producer and save the `byu_` credential privately as `INGEST_KEY`. Use the printed engine port on a local demo and HTTPS on a shared deployment.

Send from a trusted service. Anyone who can read a key bundled with a browser or mobile app can submit events. Review which fields you send because [catalog sampling and optional archives](../history/) can retain raw payloads.

See how [batch size and concurrent producers affect throughput and query latency](../benchmarks/).

For built-in batching over gRPC, see the [Python SDK](../python/) or [TypeScript SDK](../typescript/). Other languages can use the [gRPC protocol](../grpc/). The following examples use HTTP.

## Send one batch

To collect the example below, [define a metric](../authoring/) for checkout duration first. You can also send it before authoring to get a catalog example. Collection starts once a matching definition is enabled.

```sh
# Set INGEST_KEY privately to your producer key.
ENGINE=http://127.0.0.1:18081   # same-machine demo only
curl -sS -i "$ENGINE/ingest?ack=committed" \
  -H "Authorization: Bearer $INGEST_KEY" \
  -H 'Content-Type: application/json' \
  --data-binary '[{"eventName":"checkout","duration_ms":42.5,"region":"eu"},
                  {"eventName":"checkout","duration_ms":17,"region":"us"}]'
```

There is no envelope or mandatory ID/timestamp. The body can be one object or an array. A gzip-compressed body needs `Content-Encoding: gzip`. Batch up to **10,000 events and 16 MiB decoded**.

The extracted output has its own limits. A single definition can select at most 1,024 array objects per event. The whole request allows at most 100,000 emitted rows and 256 MiB of retained row payload. Leave headroom when sending batches that fan out into player or item measurements.

## Read the response in two passes

First check which events were valid. `accepted` counts valid events; `rejected` identifies bad elements by original array index and code. HTTP 200 can include a rejected element. For example, `[{"eventName":"checkout"}, "oops"]` has one valid object. The response includes the following validation fields.

```json
{"accepted":1,"rejected":[{"index":1,"code":"event_must_be_object"}]}
```

The index is zero-based. Correct just the rejected element. A number outside the engine’s decimal range yields `numeric_out_of_range`.

Then check the writes. `rows` counts extracted observations. Inspect `groups`, `unwritable_rows`, and any `retry.event_indices`. A valid event that matches no definition may yield zero rows. In the checkout example with only the example definition active, expect two accepted, two rows, and committed groups. Without that definition, two accepted and zero rows can also be correct.

| Outcome | What it means for a producer |
| --- | --- |
| 200, committed | Submitted metric groups were flushed, or there was nothing to write. Check rows. |
| 200, buffered | With `ack=buffered`, ClickHouse accepted groups into its async buffer; persistence is not confirmed. Committed is the default. |
| 207 | Partial delivery. Examine individual groups, not just the HTTP success class. |
| 400 / 413 | Fix malformed input or split an oversized request. Neither size limit silently truncates it. |
| 401 | Verify the producer key, organization and snapshot refresh. |
| 415 | Use plain JSON or gzip. |
| 422 | All extracted rows were unwritable. Inspect the row errors before sending corrected input. |
| 5xx / lost connection | Inspect the report if available. A timeout does not prove nothing was stored. |

**Delivery is at least once.** If you decide to retry based on the response, retry only the indicated events. Even those may have contributed to another, successful group. Replaying them can inflate counts and sums and bias averages. Adding an event ID to your JSON does not activate deduplication.

## Trace a single write

For a single test event, `?diagnostics=summary` adds descriptor matches, candidate evaluations, filter outcomes, and row counts to the report. This is **real ingestion**, not a dry run; use a preview for a side-effect-free expression check.

[Follow an actual response](../how-it-works/) from one accepted event to eleven observations.
