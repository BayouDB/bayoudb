# Equation composer parity

Shipped: Compose/Review replaces the separated input/formula/alignment stages.
Compact input rows, multiline completion and shortcuts, chart/table evidence,
quick ranges, whole-range evaluation, and cancellable automatic previews now live
together. Trend, correlation, SLO, and set comparison use the existing analysis
endpoint with explicit input/group selection and preserved filters/offsets.

Analysis remains exploratory; publishing saves the arithmetic equation. Stale
results retain their original labels, never replace newer evidence, and do not
count as current publication evidence. No new SQL semantics or storage schema.

Durable contracts: docs/architecture/control-plane.md, derived-metrics.md,
query-analysis.md, and DESIGN.md.

Verified: web unit/UI suite, TypeScript, lint (existing warnings only), targeted
request/cancellation/gap tests, and three isolated full-stack browser journeys
covering desktop/mobile authoring, publishing, whole-range rollups, trend,
correlation, and SLO results. Desktop/mobile screenshots inspected.
