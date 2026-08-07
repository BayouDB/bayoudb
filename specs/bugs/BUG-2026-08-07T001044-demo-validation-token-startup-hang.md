# BUG-2026-08-07T001044: Demo validation token startup hang

## Problem

`just demo` reaches “Starting the control plane and the engine” but never advances when run with an existing `.env` created before validation ingestion was added. The control plane becomes ready, while the engine exits immediately because its required validation-ingest credential is absent. The demo readiness loop does not notice the exited engine and waits for the full startup deadline.

Expected behavior: the demo environment bootstrap provisions every required demo credential, the engine becomes healthy, and the demo proceeds to seeding and Grafana startup.

Reproduction:

1. Use an existing `.env` without `BAYOU_VALIDATION_INGEST_TOKEN`.
2. Run `just demo`.
3. Observe the recipe stop making progress after the startup banner while the engine log reports a missing required validation-ingest token.

Security impact: NONE. No security exploit path identified; startup fails closed before ingestion is available.

## Root Cause Analysis

The demo environment migration knows how to generate the engine-to-control-plane synchronization credential but was not extended when the separate control-plane-to-engine validation credential became mandatory. Existing `.env` files therefore remain without the new required value. Fresh files copied from the example contain a placeholder, but the migration likewise has no rule that replaces that placeholder.

The engine correctly rejects the missing credential. The surrounding demo orchestration then polls health without checking whether the engine child has exited, which makes the fail-closed configuration error look like a controller startup hang.

Supplying a non-empty validation credential externally makes the otherwise identical demo reach its final ready banner, confirming the missing migration as the root cause.

This is a novel regression introduced by making validation ingestion mandatory. Risk level: Low.

## TDD Fix Plan

1. **RED**: Extend the demo-environment contract test with an absent validation credential and a placeholder validation credential; assert both become one generated, non-placeholder value while an explicit deployment value remains unchanged.
   **GREEN**: Add validation-ingest credential provisioning to the existing idempotent demo environment migration, using a separately generated high-entropy value.
   **verify**: `bun test scripts/demo.test.mjs`

2. **RED**: Run the real demo from an existing environment lacking the validation credential and require it to reach the final ready banner rather than waiting on health.
   **GREEN**: Reuse the migrated value through the existing `.env` source/export path; no alternate credential or fallback route is introduced.
   **verify**: `just demo`

**REFACTOR**: Keep all required demo deployment credentials in the single existing environment-migration table so future mandatory credentials have one obvious bootstrap location.

## Acceptance Criteria

- [x] Existing `.env` files missing `BAYOU_VALIDATION_INGEST_TOKEN` are migrated automatically.
- [x] Placeholder validation tokens are replaced with a generated high-entropy demo token.
- [x] Explicit non-placeholder validation tokens are preserved.
- [x] The generated validation token is distinct from the engine synchronization token.
- [x] `just demo` reaches the ready banner with the migrated environment.
- [x] All new tests pass.
- [x] Existing tests still pass.

## Resolution

**Fixed:** 2026-08-07
**Root cause confirmed:** The demo environment migration omitted the newly mandatory validation-ingest credential, so the engine exited while orchestration continued polling health.
**Fix applied:** The existing idempotent demo credential table now generates and migrates a distinct validation-ingest token while preserving explicit values.
**Hardening added:** Contract coverage proves missing and placeholder values are replaced, explicit values survive, and validation/synchronization tokens remain distinct.
**Generalize-fix sweep:** The engine has two required token credentials and the demo migration provisions both (2 required-token contracts, 2 matching bootstrap entries).
**Evidence:** `bun test scripts/demo.test.mjs`, the real `just demo` ready banner, `just test`, `bun run typecheck`, and `bun run lint` all completed successfully; lint reported warnings only.
**Commit:** `fix(demo): provision validation ingest token`
