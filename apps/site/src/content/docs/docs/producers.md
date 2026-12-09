---
title: Send events
description: Authenticate a JSON producer, send a batch, and distinguish validation from delivery.
---

You need the **engine** origin and an ingestion key (`byu_`) for the organization that should own the events. Create the key from **Ingestion keys** in the console. Keep it on the producer, not in a shipped browser or mobile app. Use HTTPS outside the trusted local demo.

## Send one batch

To collect the example below, [define a metric](../authoring/) for checkout duration first. You can also send it before authoring to get a catalog example; don’t expect a metric row until a matching definition is enabled.

```sh
# Set INGEST_KEY privately to your producer key.
ENGINE=http://127.0.0.1:8080   # same-machine demo only
curl -sS -i "$ENGINE/ingest?ack=committed" \
  -H "Authorization: Bearer $INGEST_KEY" \
  -H 'Content-Type: application/json' \
  --data-binary '[{"eventName":"checkout","duration_ms":42.5,"region":"eu"},
                  {"eventName":"checkout","duration_ms":17,"region":"us"}]'
```

There is no envelope or mandatory ID/timestamp. The body can be one object or an array. A gzip-compressed body needs `Content-Encoding: gzip`. Batch up to **10,000 events and 16 MiB decoded**; plan smaller batches if array extraction or many metrics produce more than 100,000 rows.

## Read the response in two passes

**Validation:** `accepted` counts valid events; `rejected` identifies bad elements by original array index and code. For example, sending an object and a string in an array can produce HTTP 200 with one accepted event and one rejection. Fix the bad element; resending valid siblings adds no information.

**Delivery:** `rows` counts extracted observations. Inspect `groups`, `unwritable_rows`, and any `retry.event_indices`. A valid event that matches no definition may yield zero rows. In the checkout example with only the example definition active, expect two accepted, two rows, and committed groups. Without that definition, two accepted and zero rows can also be correct.

| Outcome | What it means for a producer |
| --- | --- |
| 200, committed | Submitted metric groups were flushed, or there was nothing to write. Check rows. |
| 200, buffered | With `ack=buffered`, ClickHouse accepted groups into its async buffer; persistence is not confirmed. Committed is the default. |
| 207 | Partial delivery. Examine individual groups, not just the HTTP success class. |
| 400 / 413 | Fix malformed input or split an oversized request. Neither size limit silently truncates it. |
| 422 | All extracted rows were unwritable. Inspect the row errors before sending corrected input. |
| 5xx / lost connection | Inspect the report if available. A timeout does not prove nothing was stored. |

**Delivery is at least once.** If you decide to retry based on the response, retry only the indicated events. Even those may have contributed to another, successful group. Replaying them can inflate counts and sums and bias averages. Adding an event ID to your JSON does not activate deduplication.

For a single test event, `?diagnostics=summary` adds descriptor matches, candidate evaluations, filter outcomes, and row counts to the report. This is **real ingestion**, not a dry run; use a preview for a side-effect-free expression check.
