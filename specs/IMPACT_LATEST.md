## Target

- `apps/web/components/console/descriptor-wizard-view.tsx`: distinguish creation-time field classification from the persisted descriptor identity shown during edits.
- `apps/web/components/console/metric-wizard.tsx`: collapse descriptor and index-value selection into one event step, load the grounding payload automatically, and defer metric naming/value type until review.

## Dependents (6)

- `apps/web/app/(console)/descriptors/new/page.tsx`: mounts descriptor creation.
- `apps/web/app/(console)/descriptors/[id]/page.tsx`: mounts descriptor editing.
- `apps/web/app/(console)/metrics/new/page.tsx`: mounts metric creation.
- `apps/web/app/(console)/metrics/[id]/page.tsx`: mounts metric editing.
- `apps/web/integration/browser/phase4-authoring.pw.ts`: addresses the old metric field and step order.
- `apps/web/integration/browser/phase7-recommendations.pw.ts`: addresses the old metric field and step order for suggestion drafts.

## Affected Stories

- Phase 9 P9-F: ignored observed fields are creation scaffolding, not descriptor state.
- Phase 9 P9-G/P9-J: descriptor selection, index binding, retained-payload grounding, and metric review order.
- Phase 9 P9-I: browser acceptance must exercise the corrected console flow.

## Test Coverage

- `apps/web/components/console/metric-wizard.test.tsx`: draft and binding model invariants.
- `apps/web/components/console/key-combination-picker.test.tsx`: catalog value filtering, but not the revised dialog interaction.
- `apps/web/integration/browser/phase4-authoring.pw.ts`: rendered metric creation and extraction.
- `apps/web/integration/browser/phase7-recommendations.pw.ts`: suggestion-backed metric creation.
- Gap: descriptor editing has no focused component test.
- Gap: the descriptor/index dialog and automatic payload load require Chromium verification.

## Risk: Medium

The persistence and snapshot contracts stay unchanged, but navigation gates, preview invalidation, binding selection, and two browser journeys depend on the current step order.

## Recommended action

Keep descriptor selectors and index-binding wire formats unchanged. Change only authoring presentation and sequencing, preserve advanced multi-descriptor scheduling, then verify focused Bun tests and the rendered create/edit flows in Chromium.
