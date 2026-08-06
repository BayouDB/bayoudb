# BayouDB architecture

This directory is the durable source for the system's design decisions and contracts. Initiative checkpoints belong in [`plans/`](../../plans/); operational runbooks remain in [`docs/`](../).

| Area | Source |
| --- | --- |
| Product boundaries, topology, tenancy | [Overview](overview.md) |
| Control plane and authoring | [Control plane](control-plane.md) |
| Visual system and UI components | [Design](DESIGN.md) |
| Hosted MCP, OAuth, consent, and Catalog Operator tools | [MCP](mcp.md) |
| Ingestion, authentication, and sync | [Engine](engine.md) |
| Postgres, ClickHouse, and query contract | [Storage](storage.md) |
| Schema and definition lifecycle | [Definitions](definitions.md) |
| Events, descriptors, samples, and consent | [Events](events.md) |
| Metric extraction and indexing | [Metrics](metrics.md) |
| Derived metrics: driver-shaped alignment and query-time evaluation | [Derived metrics](derived-metrics.md) |
| AI recommendation design | [Recommendations](recommendations.md) |
| Performance, observability, and open risks | [Operations](operations.md) |

Verify structure with `test ! -e plan.md && test -f docs/architecture/README.md`.
