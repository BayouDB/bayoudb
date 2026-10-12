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

**History is opt-in.** Descriptors can retain every matching raw event for 1 hour,
1 day, or 7 days. An enabled new metric can request a creation-time backfill from
that archive through the same Rust extractor. Ordinary live activation still uses
snapshot propagation; archival gaps and expired events cannot be recovered.
[Sampling](events.md#event-sampling) remains representative authoring data, not
replay history. See [archive and backfill semantics](backfill.md).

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
- **Built-in model-provider integration.** BayouDB does not send retained events to an AI provider or generate console recommendations. Users may connect their own AI clients through the hosted MCP boundary.
- **SaaS operations.** Billing, email delivery and verification, enterprise SSO, and per-tenant infrastructure are deferred. Organization signup, invitation links, and separate platform identity administration are implemented; see [Tenant isolation](tenancy.md).

## Architecture

<!-- High-level diagram or description of how the components fit together -->

Two planes, split by responsibility, each backed by its own store:

- **Control plane — Frontend / API (Next.js) → Postgres.** Metadata and UI. Users browse data and author metric definitions and descriptors here; Postgres is the system of record for them.
- **Data plane — Engine / Core (Rust) → ClickHouse.** Events are ingested *directly* by the Rust component, not routed through the frontend API. The core pulls definitions and descriptors *from* the frontend API and writes extracted metrics to ClickHouse.

The two stores are deliberately separate: Postgres holds a small, transactional, frequently-read-but-rarely-written config set, while ClickHouse holds the high-volume append-only metric stream. Nothing in the hot path touches Postgres directly — the engine reads definitions through the frontend API and caches them in memory.

Core property to preserve: **the Rust core engine and runtime are effectively stateless.** Values are extracted with Zen and written directly to ClickHouse, which is the stateful aggregation system.

## Tenancy

A Better Auth organization is one tenant. Demo and self-hosted installs start with
one default organization; the deployment administrator can provision more. Browser
sessions, MCP grants, query keys, and producer keys each resolve one organization.
Bayou roles and namespaces are scoped within that organization.

Postgres catalogs use transaction-local tenant scope, row-level security under a
restricted role, and composite ownership constraints. The engine compiles a separate
schedule per tenant and stamps authenticated tenant IDs on metrics and retained
samples. ClickHouse reads bind that ID and use tenant-leading sort keys. Namespaces
remain a control-plane authorization subdivision and do not enter label hashes.

See [Tenant isolation](tenancy.md) for the security boundary, provisioning workflow,
and deployment requirements.
