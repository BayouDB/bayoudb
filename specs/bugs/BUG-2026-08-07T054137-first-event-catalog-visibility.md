# BUG-2026-08-07T054137: First event remains absent from Event Explorer

## Problem

When a sampling-enabled descriptor receives one matching event after its background sample writer has been idle, the planned catalog write can fail and the event never reaches Event Explorer. Sending the event a second time succeeds. A separate freshness race can also leave an already-mounted explorer rendering the page fetched before a successful asynchronous sample commit.

Expected behavior: one retained matching event reaches storage and appears in the open Event Explorer without requiring a second ingest or a manual refresh.

Reproduction:

1. Start the engine with an existing sampling-enabled descriptor and make one successful sample write.
2. Leave the sample writer idle for longer than ClickHouse's HTTP `keep_alive_timeout`.
3. Send one event with a previously unseen key value that matches the descriptor.
4. Observe diagnostics report one descriptor match and one planned sample while the catalog count does not change and the sample worker logs a transport failure.
5. Send the same event again; the catalog count increases.
6. With Event Explorer already mounted, send another successfully retained key and observe the API expose it before the explorer refreshes.

Observed proof: the local ClickHouse `keep_alive_timeout` is 10 seconds. After warming the sample client, a controlled 12-second idle experiment produced catalog counts `4 → 5 → 5 → 6`: warm write succeeded, the first post-idle write did not land, and the immediate second write did. Both post-idle ingest reports showed one descriptor match and one planned sample. Independently, after a successful write the authenticated catalog API returned four combinations while the mounted explorer still rendered three until manual refresh.

Security impact: NONE. No security exploit path identified; the defect affects availability and freshness of an authorized retained sample but does not expose payloads, bypass authorization, or corrupt metric aggregates.

## Root Cause Analysis

The sample writer uses a long-lived `reqwest::Client`. Reqwest 0.12.28 retains idle connections for 90 seconds by default, while the observed ClickHouse server closes idle HTTP connections after its deployment-configurable 10-second `keep_alive_timeout`. Sampling is intentionally sparse, so the writer routinely reuses a pooled socket that ClickHouse has already closed. Reqwest cannot safely replay this POST automatically: the first post-idle write fails as a transport error, the limiter releases its reservation, and the immediate second event opens a healthy connection and succeeds. This exactly produces the reported first-event/second-event behavior.

Retained event samples also deliberately cross an asynchronous storage boundary: the ingest response acknowledges metric work before the background writer commits planned samples. A catalog request during that short interval can return a valid page without the new combination.

Event Explorer stores that successful page in its client query cache but neither polls nor receives an ingestion-driven invalidation. The shared query configuration considers successful results fresh for 30 seconds and disables focus refetching, so the explorer can continue rendering the pre-commit result after the catalog API exposes the row.

The storage cause was verified with the 12-second idle experiment and matching sample-worker transport warnings. The freshness cause was verified in a mounted browser by comparing the stale DOM count with the larger direct API result. The descriptor resolver, single-row catalog SQL, pagination, and payload materialization were ruled out: diagnostics reported the descriptor match and planned key, and successfully stored rows appeared through the existing API.

This is a deterministic stale-connection defect plus a missing live-read refresh contract. Metric aggregation is unaffected, but an eligible raw authoring sample is dropped, so risk level is Medium.

## TDD Fix Plan

1. **RED**: Write twice through one sample writer against a server whose first connection becomes unusable while idle; require the second write to establish a new connection and complete rather than reuse the stale socket.
   **GREEN**: Disable idle connection pooling on the low-volume sample client. Keep the existing no-retry contract so an ambiguous POST is never replayed after ClickHouse may have committed it.
   **verify**: `cargo test -p bayou-clickhouse sample_writer_does_not_reuse_idle_connections`

2. **RED**: Render Event Explorer against a catalog endpoint that first returns no combinations and then returns one retained combination; assert the explorer discovers that first entry without remounting or a manual refresh.
   **GREEN**: Give the mounted catalog query a visibility-aware refresh interval so it rechecks the asynchronous catalog while the explorer is open, reusing the existing query key and API contract.
   **verify**: `bun test --preload ./test-preload.dom.ts components/console/catalog-view.test.tsx`

3. **RED**: Keep the document hidden while the refresh interval elapses and assert no background catalog request is made.
   **GREEN**: Disable interval refresh outside a visible browser document, preserving the existing no-background-fetch behavior.
   **verify**: `bun test --preload ./test-preload.dom.ts components/console/catalog-view.test.tsx`

**REFACTOR**: Keep the asynchronous acknowledgement and no-retry contracts unchanged; only prevent stale connection reuse and refresh the authorized read while its view is visible.

## Impact Assessment

### Targets and dependents

- `SampleWriter` is constructed by the engine ingestion state and the ClickHouse testkit; its public write contract is exercised directly by the ClickHouse sample integration test.
- `CatalogView` is mounted only by the Event Explorer route, while its query key is shared with descriptor and metric authoring views.
- No release-plan YAML or epic capsule owns this bug; the event-sampling architecture and bug registry are the applicable durable records.

### Coverage and risk

- Existing coverage proves direct sample serialization/storage and bounded background-queue behavior but not a write after an idle pooled connection.
- Existing catalog tests prove SQL, authorization, and manual rendering but not asynchronous first-row discovery.
- Risk is Medium: the client configuration change affects only best-effort raw samples and leaves metric writes untouched, but failure would silently omit authoring evidence. The UI change adds one bounded per-second read only while Event Explorer is visible.

### Recommended action

Proceed with a no-pool sample client regression test plus the visible-only Event Explorer refresh test. Do not add transport retries or change producer acknowledgement.

## Acceptance Criteria

- [x] The first matching event after an idle period is retained without a second ingest.
- [x] One retained matching event appears in an already-mounted Event Explorer without a second ingest.
- [x] The explorer does not poll while the document is hidden.
- [x] Manual refresh remains available.
- [x] The ingest response remains independent of best-effort sample storage.
- [x] Sample writes are not automatically retried after an ambiguous transport result.
- [x] New and affected existing tests pass.

## Resolution

**Fixed:** 2026-08-07
**Root cause confirmed:** The sparse sample writer retained HTTP connections for reqwest's 90-second default while ClickHouse closed them after 10 seconds, so the first post-idle POST used a stale socket and failed; Event Explorer also cached pages fetched before asynchronous sample commit.
**Fix applied:** The sample client now disables idle pooling and reqwest retries, opening a fresh connection for every bounded best-effort write. The visible Event Explorer refreshes its authorized catalog query once per second and remains idle in background tabs.
**Hardening added:** A deterministic sample-writer test proves two writes use separate connections when the first becomes unusable, and component tests prove first-row discovery plus hidden-document suppression.
**Generalize-fix sweep:** All `reqwest::Client` construction under `crates/` was reviewed. `SampleWriter` is the only production sparse POST client; the remaining matches are benchmark or test harness clients.
**Evidence:** Before the fix, a 12-second idle experiment produced counts `4 → 5 → 5 → 6`, requiring the second event. After the fix it produced `6 → 7 → 8 → 8`; the first post-idle event landed and the second was correctly quota-skipped (`planned_sample_count: 0`). A browser ingest advanced Event Explorer from 8 to 9 combinations in 225 ms without manual refresh. `just test` passed all workspace and web tests, including 82 `bayou-clickhouse` unit tests and 136 UI tests. `just typecheck` and `just clippy` passed; `just lint` completed with 0 errors and 16 pre-existing warnings.
**Commit:** Not created; suggested message: `fix(catalog): retain first event after idle`.
