# BUG-2026-08-10T150000: Selected namespace scope cannot be chosen first

## Problem

When an administrator creates a role and chooses **Selected namespaces** before choosing a namespace-scoped permission, the radio appears but does not actuate and no namespace choices appear. The expected behavior is that the scope choice can be made in either order; the selected namespace choices should become available immediately and remain available when a scoped permission is added.

Reproduction:

1. Open Roles and choose **New role**.
2. Click **Selected namespaces** before selecting a permission.
3. Observe that the radio remains unchanged and no namespace list is shown.

Security impact: NONE — this is a client-side role-authoring interaction; server-side role and namespace authorization remains authoritative.

## Root Cause Analysis

**Reproduce.** The role dialog renders the namespace-scope controls in a native disabled fieldset until a namespace-scoped permission is present. Native controls inside that fieldset ignore clicks, so the selected radio cannot transition and the conditional namespace list never renders. The existing flow works only when the administrator chooses a scoped permission first.

**Isolate.** The permission state is updated correctly and the scope radio has controlled checked state. The failure is isolated to the fieldset disabled gate and the matching conditional render gate; no API request is made during the interaction.

**Hypotheses considered.** A namespace-loading failure was ruled out because the dialog receives live namespaces before the interaction and the existing permission-first flow renders them. A controlled-input or radio-group issue was ruled out because the same radio transitions after a scoped permission is selected. The disabled fieldset is the single cause.

**Verify.** A regression interaction that selects **Selected namespaces** before **Manage metrics** fails against the current implementation because the radio remains unchecked and the namespace checkbox is absent. The fix will remove the ordering dependency while retaining the server's existing normalization for deployment-wide-only permissions.

Risk level: Low. The change affects only the role-authoring dialog's local interaction state; authorization and persistence validation remain unchanged.

## TDD Fix Plan

1. **RED**: Select **Selected namespaces** before selecting a namespace-scoped permission and assert that the radio is checked and the live namespace checkbox is visible.
   **GREEN**: Keep namespace-scope controls enabled while the dialog is idle and render the selected namespace list from the selected-scope state rather than from permission-selection order.
   **verify**: `bun test --preload ./test-preload.dom.ts components/console/roles-view.test.tsx`

2. **RED**: Complete the same create flow by adding the scoped permission after selecting a namespace and assert that the request persists the selected namespace scope.
   **GREEN**: Preserve the existing controlled draft and request normalization so changing permission order does not discard selected namespace IDs.
   **verify**: `bun test --preload ./test-preload.dom.ts components/console/roles-view.test.tsx`

## Acceptance Criteria

- [x] **Selected namespaces** actuates when chosen before permissions.
- [x] Live namespaces appear immediately after selecting that scope.
- [x] Adding a namespace-scoped permission afterward preserves the selected namespace.
- [x] Existing all-namespace and permission validation behavior is unchanged.
- [x] Focused and project checks pass.
## Resolution

- **Fixed:** 2026-08-10.
- **Root cause confirmed:** A native disabled fieldset blocked namespace-scope radio interaction until a scoped permission had already been selected.
- **Fix applied:** Namespace-scope controls stay enabled until save is pending, and the selected namespace list renders whenever the selected-scope radio is active.
- **Hardening added:** The role UI regression test selects namespace scope before its scoped permission and verifies that the selected namespace persists in the create request.
- **Evidence:** The focused role test, full web test suite, web typecheck, web lint, project CI-equivalent checks, and a live browser interaction all passed. The generalized sweep found zero remaining permission-order scope gates in `apps/web/components/console`.
- **Commits:** `pvk` (`test(console): cover role scope selection order`), `oyk` (`fix(console): allow role scope selection first`).
