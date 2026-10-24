# BayouDB architecture

This directory is the durable source for the system's design decisions and contracts. Initiative checkpoints belong in [`plans/`](../../plans/); operational runbooks remain in [`docs/`](../).

| Area | Source |
| --- | --- |
| Product boundaries, topology, tenancy | [Overview](overview.md) |
| Multi-tenant contract and isolation boundaries | [Tenancy](tenancy.md) |
| Control plane and authoring | [Control plane](control-plane.md) |
| Visual system and UI components | [Design](DESIGN.md) |
| Hosted MCP, OAuth, consent, and Catalog Operator tools | [MCP](mcp.md) |
| Ingestion, authentication, and sync | [Engine](engine.md) |
| Postgres, ClickHouse, and query contract | [Storage](storage.md) |
| Schema and definition lifecycle | [Definitions](definitions.md) |
| Events, descriptors, samples, and startup policy | [Events](events.md) |
| Descriptor event archives and creation-time replay | [Backfill](backfill.md) |
| Metric extraction and indexing | [Metrics](metrics.md) |
| Derived metrics: driver-shaped alignment and query-time evaluation | [Derived metrics](derived-metrics.md) |
| String insights, trend/correlation, SLOs, and set analysis | [Query analysis](query-analysis.md) |
| Top / Bottom group selection | [Series ranking](series-ranking.md) |
| Chart display sampling | [Chart sampling](chart-sampling.md) |
| Grafana-managed alert evaluation | [Grafana alerting](grafana-alerting.md) |
| Grafana variables and typed substitutions | [Grafana templating](grafana-templating.md) |
| Performance, observability, and open risks | [Operations](operations.md) |
| Kubernetes ownership, initialization, and autoscaling | [Kubernetes](kubernetes.md) |

Verify structure with `test ! -e plan.md && test -f docs/architecture/README.md`.
