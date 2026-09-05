# Guided authoring UX

## Goal

Replace the information-dense simultaneous authoring workspaces with tight, workflow-specific guided canvases that show one meaningful decision at a time while preserving all domain contracts and advanced capability.

## Scope

- Prove the interaction model in base-metric creation first.
- Retain exact extraction, validation, versioning, scheduling, authorization, and first-run behavior.
- After metric acceptance at 1440×900 and 390×844, migrate descriptor and Equation authoring using their own task-specific stages rather than a universal pane layout.

## Current verified state

- Metric creation now uses three focused stages: Choose, Shape, and Review. Only the active stage is mounted; the route owns the draft so Back/Forward preserves work.
- A compact recipe preserves context between stages. Feedback appears beside the choice it explains, while exact extraction evidence appears only on Review.
- The common path exposes descriptor/event grounding, searchable field navigation with one selected-field action area, identity, common buckets, and the commit decision. Basic / Expression / Advanced modes are always visible, reversible, and preserve one draft. Label actions toggle instead of duplicating a path, and supporting copy explains that labels group and compare series. Raw payload, Zen, arrays, filters, timestamp overrides, and scheduling remain available without crowding Basic mode.
- Metric edit opens at Shape, may return to Choose, and preserves existing breaking-version, preview, scheduling, and save behavior.
- Descriptor authoring now presents Example → Define → Review. Define defaults to Recognition and offers reversible Time and Samples modes; only one is visible at once, while the final selected-event match and consequences appear on Review.
- Equation authoring now presents Inputs → Formula → Align when needed → Review. A one-input automatic equation skips Align, while Customize or a second input introduces the focused alignment stage. Exact calculation evidence and publishing metadata appear only on Review.
- Equation inputs render as compact responsive cards with aligned aggregate, bucket, and filter facts; editing and removal stay in each card, Base/Make base stays in its footer, and a shorter dashed Add input card follows the configured inputs at the same width and top alignment. Adding or editing opens one centered transactional modal instead of expanding the stage.
- Equation filters render as compact condition cards. Available labels are one-click Add condition actions, typed values use an explicit Add value button, and observed suggestions are directly clickable; no native datalist or implicit Enter-only commit remains.
- The durable design defines source → definition → result as causality, not permanent columns.

## Remaining work

1. Validate the full guided authoring family with the user at laptop and mobile sizes.
2. Incorporate interaction feedback without expanding any common path.

## Validation

- `bun run test:ui`: 164 passed.
- `bun run test:node`: 695 passed across its three suites.
- `bun run typecheck`: passed.
- `bun run lint -- --quiet`: passed.
- `bun run build`: passed with the required local authentication build variables.
- Focused Phase 4 Chromium journey: passed, including descriptor, metric, and one-input Equation stages at 1440×900 and 390×844, transition blocking, advanced extraction, preview, and create/edit paths.
- Focused derived-authoring Chromium journey: passed for two-input alignment and the one-input Align skip.
- Descriptor and Equation component suites: passed with one active decision, reversible definition modes, conditional alignment, preview preservation, and commit blocking.

## Blockers

None.
