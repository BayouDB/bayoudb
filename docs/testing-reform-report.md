# Hegel test reform report

## What shipped

**108 Hegel properties** across five suites after the checklist follow-up, plus focused example regressions and scale probes. The normal test commands run the properties; there is no separate test server. CI uses a deterministic 1,000-case budget, and `HEGEL_DEFAULT_PROFILE=deep` raises it to 5,000. The live ClickHouse property runs 30 cases. Golden encodings, examples, race checks, and external acceptance suites remain in place. See [runner and replay instructions](testing.md#property-tests).

| Suite | Properties | Contracts exercised |
|---|---:|---|
| Rust | 25 | Frozen label and sample-key encodings, timestamp/bucket arithmetic, typed descriptor matching, index scheduling, array extraction and budgets, exact JSON numbers, replay, ingest counters, sample quota ownership, RowBinary sizes and write grouping. |
| Kubernetes operator (Go) | 25 | Shipped CRD validation and defaults, desired resources, retained credentials, DB ownership, HPA and replica ownership, migration exclusion, and rollout readiness. |
| Grafana backend (Go) | 10 | Request authoritativeness, origin validation, health/error handling, per-query isolation, scalar/time-series frame shapes, epoch milliseconds, metadata, and null vs. zero. |
| Web (TypeScript) | 23 | Query contracts, offsets and bound windows, percentile identity, sampling counters and budgets, formula tree round-trips, equation grouping, alert adapter parity, and a real ClickHouse weighted range oracle. |
| Grafana frontend (TypeScript) | 25 | Scoped and literal template expansion, expansion bounds, editor state across modes, catalog and variable metadata, request serialization, formula compilation, frame mapping, and unsampled dashboard/alert parity. |

Five implementation subagents worked in isolated lanes. Three independent reviewers started with the production contracts, without seeing the proposed properties. Their results led to additional test oracles and fixes. The standalone `hegel-review` checklist was not available during implementation; it was installed and applied afterward (see below).

## Confirmed findings and fixes

| Area | What could go wrong before |
|---|---|
| Rust ingest | Equivalent decimal spellings could disagree on acceptance; tiny negative epoch milliseconds could round into the epoch; convenience evaluators returned zero rendered bytes; numeric observations could pass write planning with an unstorable event timestamp; replay could silently accept an empty archive record; an archive failure could consume sample quota without submitting a sample. |
| Operator | Selecting an older, completed migration receipt could let applications resume while another migration was active. Readiness could count an old replica toward the new rollout. Some accepted cluster names could not produce valid Service names. Hosts differing only by case were treated as distinct, and generated Ingress names could retain uppercase. Synthesized resource requests could exceed explicit limits. |
| Grafana Go | Converting wire timestamps through `float64` could collapse distinct milliseconds and accept fractional or overflowing values. Empty query/fragment delimiters or an authority without a hostname could pass origin validation. |
| Web | Nearby distinct percentile levels could merge into a single series. An unfinished unsampled bucket could consume the point limit because completion was filtered too late. Chart sampling could lose a saved equation's unit. Grafana could normalize an invalid UTC date instead of rejecting it. Decimal offset parsing could round away a fractional second; non-string discriminants and inconsistent sampling counters could pass validation. |
| Grafana TypeScript | Decimal granularities could be misclassified due to floating-point conversion. Duplicate formula slots passed the editor but failed the API. Catalog reseeding after a namespace change could lose the datasource binding and independent panel settings. |

The ClickHouse completed-bucket filter now runs before the output limit. It leaves the tenant, metric, and range predicates intact (per `schema-pk-filter-on-orderby`); it adds no join or schema change. The live oracle compares `avg` against raw observations of unequal group sizes, with offset and half-open boundary sentinels, rather than comparing two production aggregation paths.

## Verification

Validated with Rust 1.97.1, Go 1.27.2, Bun 1.3.14, and temporary ClickHouse 26.9.19.9 / Postgres 18.4 databases.

| Check | Result |
|---|---|
| Rust `cargo test --workspace --locked -- --include-ignored` (deep profile) | **463 passed**, none failed or ignored. Formatting and all-target Clippy passed. |
| Operator `make test`, uncached deep Go test, `make test-api` | Passed race, vet, deep properties and real API-server tests on 1.30 and 1.35. Regenerating the CRD and DeepCopy code produced no diff. The envtest target now runs only the live suite. |
| Grafana `bun run check` (deep profile) | Passed the Go tests and vet, TypeScript typecheck and **124 tests**, and both Linux plugin builds. Dependency audit passed. |
| Web `bun run test` (deep profile), `typecheck`, `lint`, `build` | **1,086 unit and UI tests passed**; typecheck, lint and Next.js build passed. |
| Web direct ClickHouse integration | **14 passed**, including the generated range-average property. |
| Authenticated web live checks | Range stats, historical offsets, ranking, sampling, and analysis/Grafana parity passed. Backfill failed on both baseline and final code. |
| Demo script | **43 passed** with the normal runner and scoped scale-test timeout. |

### Baseline failures and harness triage

- **Web dependency audit remains red:** the advisory IDs and counts match the untouched lockfile (52 advisories). No new audit findings came from the Hegel dependency, and no existing advisory was suppressed.
- **Full-stack backfill remains red on baseline and final code:** the authenticated definition-creation request with `backfillHours` returned HTTP 400, `configure ClickHouse before requesting a backfill`. This is distinct from the Rust replay properties and archive tests, which passed.
- A 5-second cold Grafana cross-build timeout and a default 5-second full-day demo timeout were too short on the test host. Only those slow tests received scoped time limits. The operator's old package-wide three-minute watchdog interrupted the deep race run; the explicit three-minute API request deadline now applies only to envtest, while Go retains its normal package timeout.
- A baseline run using unpinned Bun 1.4.4 failed an MCP unit case; the same suite passed with Bun 1.3.14. Two existing metric-wizard UI tests were load-sensitive on baseline or lane runs; the final pinned suite passed all 198 UI cases. No assertions were weakened to hide these failures.
- The first combined web typecheck caught BigInt literals in a shared Grafana module compiled by the web's lower TypeScript target. The exact arithmetic remains; constructor syntax works in both builds.

## Upstream checklist follow-up

Applied [`hegel-review`](../.agents/skills/hegel-review/SKILL.md), vendored from [upstream `88dc42e`](https://github.com/hegeldev/hegel-skill/tree/88dc42e0751539d8c68208a8210f70f34f3e275d) with its MIT license. The inventory was 107 properties before the review. Findings and minimal changes:

| Checklist failure | Prior code | Change |
|---|---|---|
| Narrow decimal domain | `i128::from(tc.draw(gs::integers::<i64>()))` only generated 64-bit coefficients plus fixed anchors. | Draw every representable 96-bit Decimal coefficient; keep the exact value oracle. |
| Unrelated failure signals | `Batch::parse(trailing_value.as_bytes())` lived in the per-element accounting property. | Put request-level trailing input in the existing malformed-batch regression. |
| Missing mixed replay variant | `let page = [ArchivedEvent { ... }]` only checked an invalid record in isolation. | Place it among shrinkable counts of valid predecessors and successors; still require page rejection. |
| Fixed malformed envelopes | Go drew only a list of literal bad frames responses. | Retain fixed boundary shapes and generate wrong-typed `frames` fields with varied values. |
| Narrow decimal grammar | Grafana's `tenths` check drew one decimal place and only units divisible by ten. | Generate 1–8 places, trailing zeros and every suffix; use an integer-scaled accept/reject oracle. |
| Fixed accepted value | Grafana range cardinality checked only `value: 0` and `toEqual([0])`. | Check that accepted output preserves any drawn finite double. |
| Weak SQL ordering oracle | `completionIndex > sql.indexOf("GROUP BY ...")` could be true when grouping was absent (`-1`). | Require the grouping clause to exist before checking the order. This remains a SQL-shape property, not execution evidence. |
| Combined admission rules | `size <= 40 && (origin == ... )` combined independent name and origin requirements with fixed literals. | Isolate the two rules; generate lengths around the cap and vary host, case, port, and invalid suffix on either origin field. |

The follow-up changes only tests. The changed Rust, Go, and TypeScript tests passed under the deep profile. The live averaging tolerance compares floating-point results against an independent arithmetic model; exact wire values, timestamps, encodings, and round-trips still use exact assertions. The coverage exclusions below remain unchanged.

## What remains outside the evidence

- **Rust:** one older serde number-marker/object-key ambiguity remains. The existing parser and a fixed regression deliberately classify that spelling as reserved; accepting arbitrary JSON keys there requires a parser-boundary design decision and performance validation. Auth middleware, snapshot transport and ClickHouse sketch-accuracy verification retain example/live coverage rather than new generated models. Frozen hash and sketch format contracts were not changed.
- **Go:** the operator rejects invalid generated-Service names during reconciliation, not at CRD admission. The real Kubernetes suite simulates workload status; it does not run kubelet, workloads, ingress, storage classes or HPA control loops. Grafana frame properties stop at the SDK, not Arrow/gRPC or a running Grafana server.
- **TypeScript:** generated SDK/dashboard parity uses fixture responses. The combined alert fan-out boundary, persisted definition lifecycle, and additional generated sparse-join, ranking-before-sampling and saved-vs-standalone analysis comparisons are not covered by the new properties. Existing live tests cover representative cases. The full browser matrix and performance benchmarks were not run as part of this pass.
