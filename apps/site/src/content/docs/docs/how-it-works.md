---
title: System overview
description: Components, storage ownership, and request paths in BayouDB.
---

BayouDB separates **configuration and reads** from **event ingestion**. Producers send JSON directly to the Rust engine. The console and API are not a proxy for event traffic.

| Component | Owns | Talks to |
| --- | --- | --- |
| Web control plane | Console, catalog authoring, authorization, Query API | Postgres for configuration; ClickHouse for analytical reads |
| Rust engine | Producer authentication, event matching, extraction, writes | Control plane for snapshots; ClickHouse for observations |
| Postgres | Organizations, namespaces, descriptors, definitions, and versions | Control plane |
| ClickHouse | Bucketed metric states, catalog samples, and opted-in archives | Engine and control plane |

## Configuration path

An administrator saves a definition in the console. The control plane validates it and updates Postgres. Each engine polls for a configuration snapshot, builds its descriptor index, compiles its measurement rules, and installs the result. No per-event Postgres lookup or per-metric ClickHouse table creation is required.

## Write path

1. The producer posts JSON to the engine with an organization’s ingestion key.
2. [Descriptor selectors and index bindings](../descriptors/) choose candidate definitions. A definition matched by two descriptors is still evaluated only once for that event.
3. Each rule applies its filter, extracts values and labels, and assigns a time bucket. A queue-duration rule might produce one observation per match; a hero-damage rule might produce one per hero.
4. ClickHouse accumulates states by tenant, metric version, bucket, and label combination. The engine reports what was accepted and which writes were acknowledged. See [ingestion](../producers/) for partial batches.

## Read path

Grafana or an API client asks the **control plane** for a source, namespace, time range, and aggregation. The control plane authorizes the request, resolves versions, then reads merged states from ClickHouse. Reducing the grouping or widening buckets does not require a new ingest rule.

A successful definition save verifies the configuration path only. To verify the whole system, check for acknowledged observations and then read a point for the corresponding metric time. See the [data model](../data-model/) for identities and clocks.
