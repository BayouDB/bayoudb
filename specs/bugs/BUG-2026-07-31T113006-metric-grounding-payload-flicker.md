# BUG-2026-07-31T113006: Metric grounding payload loading flickers

## Problem

When an author opens the metric index-value dialog and selects a retained event instance, the dialog repeatedly shows and hides “Loading the matching retained payload…”, even after the selected payload has loaded.

Expected behavior: the initial catalog/payload request may show loading feedback, but background catalog refreshes must not make the selected grounding payload appear unavailable or block using the selected index.

Reproduction:

1. Open **New metric** and choose a descriptor with retained matching events.
2. Select values for every index key so the dialog loads a matching retained payload.
3. Leave the dialog open for more than one second.
4. Observe the loading message flash on each catalog refresh.

Security impact: NONE — no security exploit path identified.

## Root Cause Analysis

**Reproduce.** The dialog polls its retained-event catalog once per second while open. Its displayed loading state is derived from the query library’s `isFetching` state, which is true for both the initial request and every background refetch.

**Isolate.** The metric authoring dialog combines catalog and selected-payload fetch state into one `loading` property. That property drives both the loading message and whether the selected index can be used. The matching payload itself need not change for the message to flash.

**Hypotheses considered.** A repeated selected-payload request, dialog remount, and catalog polling were considered. The selected payload query is keyed by the selected retained-event hash, while the catalog has an explicit one-second open-dialog refresh interval. Only the catalog polling path changes the combined loading property at that cadence.

**Verify.** The open dialog refreshes the catalog every second; each refresh sets `isFetching`, and the dialog renders the reported message from the combined `isFetching` state. This exactly matches the reported once-per-second appearance/disappearance. Existing metric-wizard unit coverage passes (11 tests) but covers key-to-payload selection helpers rather than background-fetch presentation.

Risk level: Low. This is a presentation and interaction-blocking regression in metric authoring; stored data and request contracts are unaffected.

## TDD Fix Plan

1. **RED**: Extend the retained-payload metric-authoring browser journey to keep a selected index dialog open through at least one catalog polling interval and assert that the matching-payload loading message is absent after the first payload has become available.
   **GREEN**: Distinguish initial loading from background fetching in the dialog’s catalog loading state. Preserve polling and payload refresh behavior, but drive the visible loading message and index-use disablement only from an initial unresolved catalog/payload request.
   **verify**: `BAYOU_ACCEPTANCE_PHASE=5 bun run test:browser -- integration/browser/phase4-authoring.pw.ts`

2. **RED**: In the same browser journey, assert that the selected retained payload remains visible and the **Use this index** action stays enabled across a catalog background refresh.
   **GREEN**: Keep the established selected catalog entry while refreshed catalog data arrives; do not treat a background refresh as loss of the grounding payload.
   **verify**: `BAYOU_ACCEPTANCE_PHASE=5 bun run test:browser -- integration/browser/phase4-authoring.pw.ts`

**REFACTOR**: Name the initial-load and background-refresh states according to their user-visible semantics so later callers do not reintroduce `isFetching` as blocking UI state.

## Acceptance Criteria

- [x] After the initial matching payload resolves, the dialog never flashes “Loading the matching retained payload…” solely because its catalog refreshes.
- [x] The selected retained payload remains visible through a catalog background refresh.
- [x] **Use this index** is not disabled solely by a background catalog refresh.
- [x] Existing metric authoring coverage still passes.

## Resolution

**Fixed:** 2026-07-31

**Root cause confirmed:** Background catalog polling was represented as an unresolved payload load.

**Fix applied:** The metric dialog now uses each query’s initial-loading state rather than its background-fetch state when presenting loading feedback or blocking index selection.

**Hardening added:** The Phase 5 browser journey holds the second catalog request open and verifies that the selected grounding payload remains visible, the loading message stays hidden, and **Use this index** remains enabled.

**Defect-class sweep:** Two remaining `isFetching` uses were reviewed. One intentionally disables a manual refresh control; the other correctly represents expression validation in progress. No additional blocking retained-payload state exists.

**Evidence:** `BAYOU_ACCEPTANCE_PHASE=5 bun run test:browser -- integration/browser/phase4-authoring.pw.ts`, `bun run test`, and `bun run typecheck` pass. `bun run lint` exits successfully with two pre-existing React Compiler compatibility warnings in unrelated console components.

**Commit:** `fix(console): ignore catalog background refresh while authoring` (`twp`)
