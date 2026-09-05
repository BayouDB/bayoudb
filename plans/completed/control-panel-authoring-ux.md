# Control-panel authoring UX

## Goal

Recompose descriptor, metric, equation, and event-validation workflows into one source → definition → result authoring family without changing storage, engine, API, authorization, versioning, or first-run contracts.

## Shipped state

- Replaced wizard navigation with one responsive `AuthoringWorkspace`: three independently scrolling columns at genuinely wide widths (≥1600px), a stacked left region plus fixed evidence across laptop widths (901–1599px), and document-order source/definition plus one result disclosure on narrow screens. Every pane is mounted once and every workflow has one sticky summary/commit bar.
- Added shared `AuthoringEvidence<T>` state, fingerprints, last-valid preservation, cancellation, stale-response rejection, and a deterministic 200 ms authoring scheduler.
- Reworked descriptor authoring around selected/pasted/retained events, local exact typed matching, human-readable recognition, timestamp recommendations, retention/provenance, and advanced selector editing.
- Reworked metric authoring around inline descriptor/key/sample selection, an active payload-field browser, retained advanced Zen/array/binding controls, automatic selected-event preview, and persistent exact extraction evidence.
- Reworked equation authoring around inline transactional inputs, caret-aware alias/operator insertion, automatic one-input alignment, conditional multi-input alignment, debounced readiness, and explicitly run table-based calculation previews that remain visible when stale or failed.
- Kept the catalog mounted behind the sender, added selected-payload prefilling and validated sample deep links, and replaced receipts with an Accepted → Matched → Extracted → Stored/retained trace derived only from `TestEventResult`.
- Unified the charcoal/teal/moss/amber visual contract and one amber commit-action treatment. Removed the equation-specific button role.
- Updated Phase 4 and derived-authoring browser journeys for the mounted family, one-input and two-input equations, 390×844 behavior, trace/link gating, and the descriptor → metric → equation → test event → retained-sample path.

## Contracts preserved

- Existing descriptor, definition, derived validation/preview, catalog, and test-event endpoint bodies are unchanged.
- Postgres, ClickHouse, ingestion engine, snapshots, namespaces, authorization, version minting, and Query API contracts are unchanged.
- Arbitrary `PathField`/Zen editing, array fan-out, filters, selector ordering, immutable version pins, missing-value policy, scheduling, suggestion transitions, and first-run continuation remain available.

## Validation

- `bun run test:node`: 669 + 9 + 17 passed, 0 failed.
- `bun run test:ui`: 162 passed, 0 failed.
- `bun run typecheck`: passed.
- `bun run lint`: passed with 0 errors and 52 existing warnings. Browser-fixture `.next-test-*` output is now ignored explicitly.
- Focused Phase 4 browser run: 1 passed; the continuous authoring journey includes a measured 74.50 ms next-frame local response.
- Focused derived-authoring browser run: 2 passed, including two-input alignment, the 1440×900 laptop composition, and 390×844 behavior.
- Live integration: Postgres 20/20 and recommendations 6/6 passed; MCP 4/5 passed. The remaining MCP case could not bind its fixed port because an unrelated service already owns port 3000.
- `git diff --check`: passed.
- `bun run build`: Next's default Turbopack backend is blocked by the host from binding its internal CSS-worker port. The webpack backend compiled successfully, then Next's route-module type gate rejected existing helper exports in five unchanged API route files (`POSTUsing`, `GETUsing`, and `createMcpTransportHandler`).

## Remaining environment validation

- Re-run the one MCP live case and the aggregate acceptance command when port 3000 is free.
- Re-run the default production build in an environment that permits Turbopack's internal worker bind. The unchanged route helper exports remain a separate repository-wide Next 16 build compatibility issue if webpack is used.

## Relevant files

- `docs/architecture/DESIGN.md`
- `docs/testing.md`
- `apps/web/components/console/authoring-evidence.ts`
- `apps/web/components/console/wizard.tsx`
- `apps/web/components/console/descriptor-wizard-view.tsx`
- `apps/web/components/console/metric-wizard.tsx`
- `apps/web/components/console/derived-wizard.tsx`
- `apps/web/components/console/catalog-view.tsx`
- `apps/web/components/console/test-event-drawer.tsx`
- `apps/web/integration/browser/phase4-authoring.pw.ts`
- `apps/web/integration/browser/derived-authoring.pw.ts`
