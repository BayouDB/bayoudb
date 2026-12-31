---
title: Troubleshoot missing or unexpected data
description: Trace a bad result from producer acknowledgement through matching, storage, and query selection.
---

## I can only see the dashboard

1. Record the exact time range, timezone, namespace, source and version. Check the error shown on the panel. A permission failure, an invalid query and a successful empty result need different fixes.
2. Clear filters and grouping. Widen the time range and choose a compatible interval. A new metric can have less history than its dashboard. Check whether the latest bucket is still open.
3. Restore filters one at a time. If the issue affects an equation, inspect each pinned input over its own shifted window. A missing group or a zero denominator can omit the result.
4. If you still see a gap, give the operator the UTC window, version, filters, granularity and any error code. Leave keys and customer payloads out of the report.

## I cannot start the demo

Use `./demo.sh status` and `./demo.sh logs` from the trial directory. If an application port is taken, [start with an override](../quickstart/#if-startup-stops). The separate developer workflow uses `.demo/logs/`. Keep local credentials with their matching databases.

## No points after publishing

Preview one known event before sending traffic. Replaying a batch after losing the acknowledgement can duplicate measurements.

For [gRPC producers](../grpc/), check the gRPC host and port, TLS trust and ingestion key. Inspect individual receipts even after a successful RPC. A `nothing_to_write` result directs you to matching and extraction below. For `unknown` or `partial`, reconcile writes before replaying events to avoid duplicates.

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

Optional OpenTelemetry metric export over OTLP/HTTP is off by default; the [observability guide](https://github.com/BayouDB/bayoudb/blob/main/docs/observability.md) describes setup and write-group counters. Share status, stable reason codes, metric version, time range, and sanitized configuration when reporting a problem. Do not share keys or raw customer payloads.

See [Monitor ingestion and storage](../monitoring/) for request-level diagnostics and how to interpret write-group telemetry.
