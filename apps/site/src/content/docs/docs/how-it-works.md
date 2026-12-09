---
title: Follow an event
description: Understand the division between configuration, extraction, storage, and query-time aggregation.
---

Consider a match-completion event: the match happened in one region, involved ten heroes, and has one overall queue duration. One producer POST can feed a queue-duration metric once and a hero-damage metric ten times. An **event** is what the producer sends; an **observation** is one value a metric extracts.

## The write path

1. An administrator creates a descriptor and metric in the console. The Next.js control plane stores configuration in **Postgres**. A new metric is a metadata change, not a new analytical table.
2. Each Rust engine polls the control plane and installs a configuration snapshot. The producer sends JSON directly to the engine, not through Next.js. No Postgres lookup is needed for each event.
3. The engine resolves descriptors, selects definitions by their index bindings, then evaluates their filters and value expressions. Even if two descriptors select the same definition, it evaluates only once for this event.
4. For each observation, the engine computes a time bucket and a label set. **ClickHouse** accumulates mergeable aggregate states by metric version, bucket, and label combination. The raw payload is not the unit of metric storage.

## The read path

Grafana or an API client asks the control plane for a metric in a namespace over a UTC interval. The control plane authorizes the read, resolves the logical definition to its version(s), and asks ClickHouse to merge the relevant states. An average across two platforms weights every observation equally, not every platform equally.

A **series** is one sequence of points for a version, measurement, and projected label set. Store region and platform together and you can later ask for either, both, or neither. You cannot introduce a new grouping key that the definition never stored.

## Which clock am I looking at?

- **Arrival time:** when the engine received the event. Useful for “is traffic arriving now?” in Overview.
- **Metric time:** the descriptor or metric’s configured timestamp, rounded down to a bucket. If a producer sends an old event now, its chart point may be days back.
- **Configuration time:** when an engine loads an edit. A save is not a simultaneous cutover across replicas.

Configuration lives independently of analytical storage: being able to save a definition does not prove that any observations have been written. Verify both the ingest report and the stored metric. See [metric history](../history/) for what remains after a definition changes.
