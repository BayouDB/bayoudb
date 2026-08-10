# Overview and boundaries

A multi-module database system for ingesting raw JSON events and extracting user-defined metrics from them.

> **This directory holds design and rationale** — architecture, contracts, and the reasoning behind every decision that is still load-bearing. Initiative checkpoints live in [`plans/`](../../plans/).

## Overview

Most metrics systems make you decide what to measure at instrumentation time. A producer calls `counter.increment("login.success", {platform: "pc"})` and that choice is baked into deployed code. When someone later asks for p99 login duration broken out by region, the answer is: change the producer, redeploy, wait. The data needed to compute it was never sent.

BayouDB moves that decision out of the producer. Producers send whole events as raw JSON — no schema, no required fields, no negotiation:

```json
{ "eventName": "login", "appName": "web", "duration_ms": 42, "platform": "pc", "region": "us" }
```

Extraction is configured separately, against traffic already flowing: *"when `eventName` is `login`, extract `$.duration_ms` as a numeric value, labeled by `$.platform` and `$.region`, bucketed at 30 seconds."* That definition goes live within seconds and can be edited or removed without touching a producer. This suits teams whose event streams are polyglot, or whose producers they do not control — the cost of being wrong about what to measure drops to editing a rule.

The workflow:

1. **Send events.** Point producers at the ingest endpoint.
2. **Define descriptors** — which fields identify a kind of event (`eventName` + `appName`). These make extraction selective, so a rule is only evaluated against events it could plausibly match.
3. **Define metrics** — value, labels, filter, granularity. Authored in a UI with live rule validation and a preview run against real sampled traffic, so you see what a rule extracts before saving it.
4. **Query** the resulting aggregations through the API, the UI, or Grafana.

Mechanically: a stateless Rust engine receives events, resolves descriptors, evaluates rules with [Zen](https://github.com/gorules/zen), and writes pre-bucketed rows into ClickHouse, which does the aggregation. A Next.js app owns authoring, metadata, and the query surface. See [Architecture](overview.md#architecture).

**One honest limit.** "Decide later" means later than *instrumentation*, not later than *ingest*. Extraction happens as events arrive and raw payloads are not retained, so a new definition produces data from the moment it is created — there is no backfill over history. [Sampling](events.md#event-sampling) keeps a small window of raw payloads, but for authoring and preview, not replay.

## Goals / Non-Goals

### Goals

- **Unopinionated about incoming data.** Rather than imposing a schema or strong requirements on producers, data arrives raw (JSON for now) and injectable rules drive runtime extraction of the specific pieces we care about.
- **Horizontally scalable core.** The engine scales by adding containers/nodes. Multiple ways to get data in: `POST` requests to start, Kafka consumption later.
- **Metrics as dynamic extraction.** A metric's job is to pull a value out of an incoming JSON event, plus any labels (e.g. `platform`, `region`), and push it downstream to ClickHouse so its AggregatingMergeTree can serve dynamic aggregations.
- **Polyglot data in, queryable aggregations out.** You instruct the system what to extract and over what granularity; the resulting aggregations are queryable through the frontend API, with additional layers on top (e.g. a Grafana plugin).
- **Tens to thousands of live metric definitions.** Supported via highly efficient in-memory indexes (see [Data Descriptors](events.md#data-descriptors) and [Scheduling & Indexing](metrics.md#scheduling--indexing)).
- **Performance is a first-class priority, not a later optimization.** Consume, process, and write events as fast and as efficiently as the hardware allows — line speed as the deliberately unreachable target. See [Performance & Benchmarking](operations.md#performance--benchmarking).

### Non-Goals

Explicitly out of scope for now. Each is a deliberate deferral, not an oversight.

- **Kafka consumption.** Designed for, not built yet. `POST` is the only ingestion path in v1.
- **Exactly-once delivery.** At-least-once is accepted; see [Delivery Semantics](engine.md#delivery-semantics).
- **Bounded late arrival.** Events may land for arbitrarily old buckets, unbounded.
- **Cardinality enforcement.** A known hazard we knowingly ship without — see [Knowingly shipping without](operations.md#knowingly-shipping-without).
- **Automatic or implicit AI disclosure.** Phase 7 recommendations require a separate, explicit AI opt-in; sampling consent alone never authorizes third-party processing.
- **Multi-tenancy.** Single tenant for v1, with `tenant_id` reserved in the ClickHouse sort key so it stays retrofittable — see [Tenancy](overview.md#tenancy).

## Architecture

<!-- High-level diagram or description of how the components fit together -->

Two planes, split by responsibility, each backed by its own store:

- **Control plane — Frontend / API (Next.js) → Postgres.** Metadata and UI. Users browse data and author metric definitions and descriptors here; Postgres is the system of record for them.
- **Data plane — Engine / Core (Rust) → ClickHouse.** Events are ingested *directly* by the Rust component, not routed through the frontend API. The core pulls definitions and descriptors *from* the frontend API and writes extracted metrics to ClickHouse.

The two stores are deliberately separate: Postgres holds a small, transactional, frequently-read-but-rarely-written config set, while ClickHouse holds the high-volume append-only metric stream. Nothing in the hot path touches Postgres directly — the engine reads definitions through the frontend API and caches them in memory.

Core property to preserve: **the Rust core engine and runtime are effectively stateless.** Values are extracted with Zen and written directly to ClickHouse, which is the stateful aggregation system.

## Tenancy

**Single tenant for v1 — with one column reserved.**

The v1 deployment is one tenant for the engine and ClickHouse data plane, but human visibility is namespace-scoped. Better Auth authenticates local users; Bayou user IDs and role grants determine which namespace-owned definitions and query results a browser user may see. `definitions:read`, `definitions:write`, and `queries:read` may be granted for all current/future namespaces or a selected set, and the permission plus namespace must come from the same role grant. Deployment-wide permissions remain global, and the immutable `Administrator` role bypasses these checks.

Namespaces are Postgres logical control-plane scope only. Their UUIDs never become engine or ClickHouse tenants and never enter metric versions, descriptors, snapshots, ClickHouse rows, or `label_hash`. The constant `tenant_id` reserved in the ClickHouse sort key is a future data-plane tenancy seam, not a human authorization filter.

The one exception is the ClickHouse sort key, which reserves `tenant_id` in the **leading position** from day one, holding a constant value:

```sql
ORDER BY (tenant_id, metric_id, bucket_ts, label_hash)
--        ^^^^^^^^^ constant in v1
```

Why this one thing and nothing else: virtually every part of multi-tenancy is cheap to retrofit. A `tenant_id` column in Postgres is a migration and a backfill. UI filtering is application code. Descriptor identity is a schema change on a small table. But ClickHouse permits *appending* to a sort key only under narrow conditions and **never prepending** — and `tenant_id` has to be a prefix to be useful, so one tenant's queries scan only their own data. Adding it later means building a new table and re-inserting all history through it, which on the high-volume metrics table is the most expensive migration in the system.

A constant column compresses to nearly nothing and a constant sort-key prefix does no discriminating work at query time, so the reservation costs approximately zero. It buys back the only door that is genuinely expensive to reopen.

If multi-tenancy ever arrives, these are the places it reaches: descriptor identity (two tenants sending `eventName: "login"` must resolve to different descriptors), ingestion auth (an API key would identify a tenant, and the engine would stamp it per row), sample isolation (cross-tenant sample access would be a breach, not an annoyance, given what payloads may contain), and AI suggestions (tenant A's samples must never inform tenant B's).

