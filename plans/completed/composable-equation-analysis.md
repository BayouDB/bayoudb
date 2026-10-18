# Composable equation analysis

Implemented on `feat/composable-equation-analysis`.

Equations persist up to eight named analysis operands over pinned base inputs.
Their results can feed arithmetic or become the final output. The console supports
promotion, editing, preview, review, publication, and reopening; Grafana catalog
queries and alerts execute the same saved definition with units and notices.
Postgres migration 0028 preserves version immutability. Canonical signatures keep
unchanged saves on their existing version, including after JSONB serialization.

Durable contract: [derived metrics](../../docs/architecture/derived-metrics.md),
[analysis](../../docs/architecture/query-analysis.md), and
[Query API](../../docs/query-api.md). Source offsets, filters, and mappings remain
query-time inputs. Scalar analyses require whole-range evaluation and a stored
sampling interval. Sampling/ranking and recursive saved equations are outside scope.

Validation:
- Web unit/component suites and final node suite, typecheck, and lint pass
  (42 existing lint warnings; no errors).
- Real Postgres/ClickHouse analysis API and SQL suites: 14 tests pass, including
  persistence, historical versions, source review, tenant isolation, and alert parity.
- Additional SQL guard checks pass for empty drivers, division by zero, and limits;
  coverage includes all operations and eight simultaneous calculation nodes.
- Existing range/offset/sampling/ranking integration suites: 4 tests pass.
- Grafana check passes: TypeScript, Go tests/vet, 99 tests, and plugin build.
- Final browser authoring suite: all 4 journeys pass.
  Desktop/mobile screenshots inspected. Publish/reopen and no-op version UI checked.

No remaining implementation work or blockers.
