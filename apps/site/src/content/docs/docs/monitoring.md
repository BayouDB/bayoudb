---
title: Monitor ingestion and storage
description: Use the overview, request diagnostics and optional OpenTelemetry metrics to locate a collection failure.
---

Start in **Overview** for an organization-wide traffic question. Select a namespace when investigating a metric. One incoming event can match several definitions or emit many array items, so the two views count different things.

| Question | Signal | Interpretation |
| --- | --- | --- |
| Is traffic reaching this organization? | Accepted and rejected events on Overview | A producer can receive a successful response for a partly rejected batch. Read its per-element report. |
| Did traffic belong to the intended family? | Unmatched counts and the Event catalog | Samples let you inspect field names and scalar types. Sampling intervals make sample counts unsuitable for estimating throughput. |
| Did the engine try this definition? | Candidate evaluations in single-event summary diagnostics | A matched descriptor with zero candidates usually points to bindings or enabled status. |
| Did extraction yield an observation? | Filter outcomes, value misses, empty arrays, rows emitted | Compare a payload of the same shape in the metric wizard. Check item and event scopes separately. |
| Were the observations written? | Per-group acknowledgement and stored observations | A committed group is queryable. A buffered acknowledgement leaves persistence outstanding. |

## Trace a specific request

Use a synthetic event with a known measurement and label set. Preview it first. For a real write, send it once with `ack=committed&diagnostics=summary`. Record the snapshot version, matched descriptors, evaluated candidates and emitted rows. Inspect the group results. Query the current version around the event's metric time with no filters. Add the expected filter only after establishing the baseline.

If the producer lost the response, its write may already have succeeded. Avoid using another copy of the same batch as a health probe. The [producer guide](../producers/) explains retry indices and partial delivery.

## Export engine metrics

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to your OTLP/HTTP collector and enable the metrics tracing target with `RUST_LOG=info,bayou::metrics=info`. Restart the engine with those settings. The optional local observability stack and its dedicated ingestion key are documented in the [collector setup](https://github.com/BayouDB/bayoudb/blob/main/docs/observability.md).

Compare attempted, committed and failed **write groups**, row counts, write latency, and partition fan-out over the same interval. These instruments describe the client submissions. ClickHouse can combine several submissions into one asynchronous flush. When storage latency rises with a stable event rate, check how many rows and partitions each request produces before concluding that producer traffic has increased.

## Report a reproducible problem

Include the observed HTTP status and reason code, namespace, metric version, UTC query interval, grouping and bucket width. Provide a synthetic payload that exhibits the same type and path behavior. A screenshot of a chart alone cannot distinguish a filter mismatch from an empty bucket. Use the [troubleshooting guide](../troubleshooting/) to narrow the failing stage.
