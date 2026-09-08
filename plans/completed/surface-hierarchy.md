# Console surface hierarchy

Shipped: opaque canvas/card/raised/inset surface roles, stronger control contrast, shared card and pane boundaries, canvas gutters, and distinct navigation/chrome. Metric and descriptor authoring group configuration and examples in labelled panels; the metric inspector separates example selection from output, and Zen separates the editing well from reference tools. Payloads and extracted values use inset surfaces. Long pane headers wrap.

The dark palette, compact controls, authoring behavior, and scroll ownership are preserved. Durable rules live in `docs/architecture/DESIGN.md` and `control-plane.md`.

Validation: 157 UI tests; all three Phase 4 authoring and both Phase 6 query browser journeys; typecheck; production build. Lint: zero errors, 43 existing warnings. Desktop/mobile screenshots inspected for authoring and query, plus desktop overview and metric catalog. Primary/secondary text on changed work and selection surfaces exceeds 4.5:1; control borders meet 3:1 against card, raised, and popover surfaces. Browser assertions now use the existing measurement display formatter.
