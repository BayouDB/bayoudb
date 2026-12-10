---
title: Troubleshoot missing or unexpected data
description: Trace a bad result from producer acknowledgement through matching, storage, and query selection.
---

Start with one known event and one intended metric. Don’t replay a production batch to diagnose a gap: a lost response can hide successful writes. Use an expression preview first; send a **fresh** test event only if you intend it to count.

## No points after publishing

1. **Did the event arrive?** Check the producer’s HTTP response, `accepted`, and per-element rejections. A 401 on ingest often means wrong credential type, revoked key, or wrong engine. A 503 can indicate unavailable storage or an engine not yet ready; inspect configuration and engine logs.
2. **Did it match?** Inspect **Overview** organization traffic and the **Event catalog**. Unmatched examples suggest a descriptor selector mismatch. Compare exact paths and scalar types. A catalog example proves a sample was retained, not that the metric collected a point.
3. **Was the metric scheduled?** Check enabled status, source descriptor, and bound key values. Wait for the snapshot poll after saving. A single fresh event with [summary diagnostics](../producers/) separates no descriptor match from no candidate definition.
4. **Did extraction succeed?** Preview the same shape. Check filter false versus filter error, value type, missing label paths, and timestamp encoding. In array mode check item scope and whether the selected array was empty.
5. **Did storage confirm rows?** Compare the producer’s group outcomes with the namespace’s stored-observations summary. Summaries refresh periodically and count observations, not unique events. Unavailable storage is not a zero count.
6. **Did the query select them?** Start with current version, no filters, no grouping, and a range around the **event timestamp**. Check the organization and namespace. If the chart excludes open buckets, wait for the bucket to finish. Only then add filters, grouping, or a formula.

## The number looks wrong

| Symptom | Check |
| --- | --- |
| More observations than requests | An array can emit several rows per event; multiple metrics can measure one event. Retries may also duplicate observations. |
| A rate falls at the right edge | The current bucket may still be filling. Compare completed buckets before interpreting a drop. |
| Daily p95 or distinct count disagrees with a spreadsheet | Are you averaging minute p95s or summing per-platform distinct counts? Use entire-range mode to merge the original states. |
| Chart starts at a recent edit | Check version history. A breaking edit creates a new series; a current-version read excludes earlier versions. |
| Equation has gaps but its inputs both have points | Compare the exact group labels and bucket boundaries. Missing matches and zero denominators can omit output; absence is not zero. |
| New metric has no old data despite catalog samples | Samples are for preview. Only a creation-time [archive backfill](../history/) can measure retained events retrospectively. |

## Which surface can tell me more?

**Overview** separates organization traffic (incoming/accepted/rejected/unmatched) from namespace metric activity (evaluations, filtered/missing values, extraction errors, stored observations). Its rolling hour/day summaries use arrival activity, not the historical chart window. They are operational indicators, not billing or exactly-once receipts.

**Logs and telemetry:** for the demo, inspect `.demo/logs/` locally. Optional OpenTelemetry metric export over OTLP/HTTP is off by default; the [observability guide](https://github.com/BayouDB/bayoudb/blob/main/docs/observability.md) describes setup and write-group counters. Share status, stable reason codes, metric version, time range, and sanitized configuration when reporting a problem. Do not share keys or raw customer payloads.

See [Monitor ingestion and storage](../monitoring/) for request-level diagnostics and how to interpret write-group telemetry.
