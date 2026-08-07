# BUG-2026-08-07T001810: Demo validation URL returns 503

## Problem

The logged-in demo test-event drawer accepts an event but reports `Request failed (503)`. The control route returns `validation_ingest_not_configured` even though the demo engine and validation credential are running.

Expected behavior: `just demo` provisions the complete server-only validation publisher configuration, and submitting the seeded event reaches the private validation route.

Reproduction:

1. Start `just demo` with an existing `.env` created before validation ingestion was added.
2. Sign in and open the test-event sender.
3. Submit the seeded JSON object.
4. Observe HTTP 503 with `validation_ingest_not_configured`.

Security impact: NONE. No security exploit path identified; publication fails closed before an engine request.

## Root Cause Analysis

The previous demo migration added the mandatory validation credential but did not add the matching server-only validation endpoint. Existing environments therefore start both processes successfully while the web publisher sees an incomplete token-plus-URL configuration and intentionally returns 503.

The affected environment has a non-empty validation token and no validation URL. The real browser request returns the publisher’s exact missing-configuration envelope, verifying that the failure occurs before network access to the engine.

This is the same demo-environment migration defect class as the startup failure, affecting the second half of one required configuration pair. Risk level: Low.

## TDD Fix Plan

1. **RED**: Extend the demo environment contract test to cover missing and placeholder validation URLs and assert the local private route is installed while an explicit URL remains unchanged.
   **GREEN**: Add `BAYOU_VALIDATION_INGEST_URL` to the existing idempotent demo environment migration table.
   **verify**: `bun test scripts/demo.test.mjs`

2. **RED**: Exercise the real cookie-authenticated sender in a migrated demo and require the response to advance beyond `validation_ingest_not_configured`.
   **GREEN**: Source and export the migrated URL through the existing demo process environment without adding a public-ingest fallback.
   **verify**: `just demo`, then submit the seeded event through the browser.

**REFACTOR**: Keep the validation token and URL adjacent in the single demo migration table.

## Acceptance Criteria

- [x] Missing validation URLs are migrated to `http://127.0.0.1:8080/ingest/validation`.
- [x] Placeholder validation URLs are replaced.
- [x] Explicit validation URLs are preserved.
- [x] The browser sender no longer returns `validation_ingest_not_configured`.
- [x] The seeded event reaches the private validation route and returns a normal report or snapshot-pending result.
- [x] New and existing tests pass.

## Resolution

**Fixed:** 2026-08-07
**Root cause confirmed:** The demo migration provisioned the validation token but omitted its required server-only URL, leaving the web publisher intentionally unconfigured.
**Fix applied:** The existing migration table now installs the local private validation route for missing or placeholder values and preserves explicit endpoints.
**Hardening added:** Contract coverage proves missing/placeholder migration and explicit-value preservation for both members of the validation publisher configuration pair.
**Generalize-fix sweep:** The validation publisher consumes exactly one token-plus-URL pair; both keys are now adjacent in the demo migration and covered together.
**Evidence:** The real browser path changed from HTTP 503 `validation_ingest_not_configured` to HTTP 200 `report`; `bun test scripts/demo.test.mjs`, `just test`, `bun run typecheck`, and `bun run lint` completed successfully, with lint warnings only.
**Commit:** `fix(demo): provision validation ingest URL`
