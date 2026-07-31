# BUG-2026-07-31T120024: Metric list navigation buttons emit Base UI warnings

## Problem

Opening the metrics list logs this Base UI error for its **New metric** controls:

> A component that acts as a button expected a native `<button>` because the `nativeButton` prop is true.

Expected behavior: navigation actions render as links without a native-button requirement or accessibility warning. Commands that mutate metric state continue to render as native buttons.

Reproduction:

1. Open the metrics page as a user who can create metrics.
2. Observe the browser console.
3. The Base UI native-button warning identifies `MetricList`.

Security impact: NONE — no security exploit path identified.

## Root Cause Analysis

**Reproduce.** The browser stack identifies `MetricList`; it renders two **New metric** controls that compose the shared Base UI button component with a Next.js link.

**Isolate.** The shared button defaults to `nativeButton: true`, which is correct for mutation controls. Its rendered child for each **New metric** action is a link, not a native button, so Base UI correctly reports that the configured semantics do not match the rendered element.

**Hypotheses considered.** The table action link, the enable/disable commands, and the two **New metric** controls were examined. Only the two composed `Button`/link navigation controls invoke the shared button component with a non-button render target.

**Verify.** Both affected controls use the same button/link composition and omit `nativeButton={false}`. The warning text explicitly prescribes setting that prop for non-button rendering, confirming one root cause.

Risk level: Low. Navigation remains functional, but the console warning signals incorrect semantic configuration that can affect form and accessibility behavior.

## TDD Fix Plan

1. **RED**: Add a metric-list UI test for an authorized user that renders both **New metric** navigation controls and asserts no Base UI native-button warning is emitted.
   **GREEN**: Mark both composed button/link navigation controls as non-native buttons while leaving mutation actions as native buttons.
   **verify**: `bun test --preload ./test-preload.dom.ts components/console/metric-list.test.tsx`

2. **RED**: Assert the authorized metrics list exposes **New metric** as a navigable link, while enable/disable and delete actions remain buttons.
   **GREEN**: Preserve each action’s correct element semantics after the Base UI configuration change.
   **verify**: `bun test --preload ./test-preload.dom.ts components/console/metric-list.test.tsx`

**REFACTOR**: None; this is an explicit per-action semantic decision.

## Acceptance Criteria

- [ ] The metrics list produces no Base UI native-button warning for **New metric**.
- [ ] Both **New metric** entry points remain links to metric authoring.
- [ ] Metric mutation actions remain native buttons.
- [ ] Existing metric-list tests pass.

## Resolution

<!-- filled in by validate-fix -->
