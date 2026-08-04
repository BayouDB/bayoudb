# BUG-2026-08-04T014239: Grafana namespace selection crashes Explore

## Problem

Selecting the `testing` namespace and then `duration-rt` in Explore rendered Grafana's generic **An unexpected error happened** boundary instead of a query error.

Security impact: NONE — this is a client state and error-presentation failure.

## Root Cause Analysis

**Reproduce.** A Docker-reachable control plane and rebuilt plugin reproduced the operator flow: choosing `testing` loaded its `duration-rt` catalog, while the namespace combobox visibly reverted to `default`. Selecting the metric then issued an invalid cross-namespace query.

**Isolate.** Two target-transition defects compounded. Grafana renders a stale query prop after the editor commits a namespace change. The previous repair tried to identify that stale prop by `JSON.stringify` equality; Grafana normalizes and reorders target fields, so a stale target falsely looked new. Separately, clearing source fields rebuilt the target from known Bayou fields and dropped Grafana's runtime datasource binding. Grafana then retained the old serialized target, so local UI state and the executable query diverged.

**Hypotheses considered.** A catalog race was ruled out because generation-stamped catalog loading correctly returned testing's definitions. The Query API failure was secondary: the stale `default` namespace was paired with the testing definition. A stale-prop ordering mismatch was reproduced with a reordered target; a runtime datasource-binding loss was reproduced by asserting the namespace-clear commit preserves the binding.

**Verify.** Namespace transitions now reject every incoming target naming a different namespace until Grafana echoes the selected namespace, and clearing source fields retains the runtime binding. Both regression assertions pass. In the rebuilt Grafana plugin, selecting `testing` visibly retains `testing`, choosing `duration-rt` persists both testing's namespace ID and its definition ID in the Explore URL, and `sum()` executes with no query or React error.

Risk level: Medium. A normal operator flow made a valid metric query target a different namespace.

## TDD Fix Plan

1. **RED**: Synchronize a stale target with all prior query fields in Grafana's normalized property order while a new namespace catalog loads.
   **GREEN**: Treat a namespace selection as an atomic transition and ignore incoming targets from every other namespace until acknowledgement.
   **verify**: `bun test tests/session.test.ts`
2. **RED**: Clear a selected source on a target that carries Grafana's runtime datasource binding.
   **GREEN**: Remove only source-owned Bayou fields and retain the rest of the target.
   **verify**: `bun test tests/session.test.ts`
3. **RED**: Reject a query with a raw proxy error object.
   **GREEN**: Convert query failure details to Grafana's `{ data, error: { message } }` result.
   **verify**: `bun test tests/datasource.test.ts`

## Resolution

- Namespace synchronization is keyed to the selected namespace, not the incidental property order of a Grafana target object.
- Source clearing retains Grafana's datasource binding, so the parent query state acknowledges and persists the namespace selection.
- The datasource still normalizes proxy failures to a string query error.
- Live Explore retains `testing` for `duration-rt`, persists the matching namespace and definition IDs, and runs `sum()` without an error.
- The demo control plane binds to all interfaces, so Grafana's container proxy can reach the standard `host.docker.internal` origin.
