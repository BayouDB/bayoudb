# Control-plane visual system

## Product character

BayouDB uses a dark workspace inspired by the landing page at dusk. The sign-in scene includes animated wildlife and a skiff. The overview uses the still landscape alone. Forms and data sit on quiet ink surfaces. Fraunces connects the wordmark and welcome headings to the site, Geist carries navigation and working text, and IBM Plex Mono distinguishes paths, expressions and data.

The workspace puts event samples, descriptors and metrics in reading order. The overview teaches this sequence with a checkout event, then gives traffic and namespace health priority once metrics exist. A test event is a real write. Examples, previews and saved configuration must remain distinct. Users can start with their own data or go directly to a tool. Navigation and shortcuts respect the same capabilities as their destinations.

## Namespace scope

A **namespace** is a stable UUID scope over logical base and derived metric definitions, owned by Postgres. It is not a tenant, not a descriptor property, not a ClickHouse key, not an engine-snapshot field, and not part of metric-version identity: descriptors stay global, metric versions stay the only series identity on the write path, and the engine is unaware namespaces exist. It scopes the control plane and, later, authorization — never physical storage.

Visually `/namespaces` is the dedicated management surface in the rail's **Workspace** group. The Metrics toolbar retains one namespace scope selector beside its catalog-type toggle and search. Writers see a separated **Create namespace** action at the bottom of that selector; successful creation selects the new namespace in Metrics. A namespace name is display text and is rendered as such; the UUID stays in the URL. Where a scope is missing or gone, the surface says so in place and stays interactive rather than silently substituting another scope.

## Stack and sources of truth

Tailwind CSS v4 tokens in `apps/web/app/globals.css` are the sole visual-token source. `<html className="dark">` remains for Base UI, shadcn, and Recharts compatibility; `:root` is the single canonical dark token set. Components compose local wrappers in `apps/web/components/ui/*`, built on shadcn `base-nova`, Base UI, and Lucide. Route code owns composition and domain behavior, not primitive appearance.

## Component-selection rules

Feature modules MUST compose local `apps/web/components/ui/*` wrappers. When shadcn/Base UI lacks a needed primitive, add a local wrapper that follows `apps/web/components.json` (`base-nova`, CSS variables, Lucide); do not style a raw control or introduce another component library. Feature modules MUST NOT render `NativeSelect`, raw user-facing `button`, `checkbox`, `select`, `option`, `textarea`, dialog, or listbox elements. Native elements are allowed only inside a local UI wrapper, a Base UI `render` adapter, or an `Input` type whose browser semantics are required (currently local datetime and numeric entry).

## Color roles

Dark plum surfaces use warm white text. Apricot marks primary actions and selected navigation. Lavender distinguishes focus and in-workspace selection. Green, gold, blue and rose convey status, always accompanied by text or an icon. Syntax and chart palettes are independent. Keep ordinary expression identifiers neutral and reserve error feedback for settled diagnostics. The illustration may use a scrim for legibility.

## Surface hierarchy

The page `background` is the darkest canvas. Major work areas use an opaque `card` fill, separated by canvas gutters; their identity must be apparent without tracing a border. `surface-raised` distinguishes panel headers and supporting reference tools. `surface-inset` recesses code editors, payloads, and extracted values within a panel. `popover` sits above these work areas, and `sidebar` separates permanent navigation from the canvas. Shared Card and console Pane wrappers own panel boundaries; borders and restrained shadows reinforce the fill, rather than supplying the only separation. Do not dilute major surfaces with opacity utilities.

All metric drafts share the same measurement workspace. Place the field, Zen and count controls together, expose event and array sources and filtering in place, and keep exact results beside the active measurement. A selected sample supplies the scope and extraction. Name and namespace belong on the required Review step. During measurement, reserve space for the output and its status so that typing in Zen keeps the event selector and JSON in place. Mark earlier results as previous while validation runs. The inspector separates example selection from the selected event's output, and the Zen editor separates its editing well from its reference tools. Descriptor authoring uses the same configuration/example grouping. Independent sections receive more space than related fields, while control dimensions and scroll ownership stay compact and unchanged.

## Interaction states

Focusable controls use the shared direct-control states: control surface and input border at rest; hover border and control surface; visible ring and border on focus; muted, non-interactive disabled state; semantic danger border/ring when invalid. Buttons retain a one-pixel press translation. Popup triggers show active control state while open. Status color is never the only state signal.

## Density, radius, and type

Give page titles, decisions and primary actions space. Keep table rows and secondary controls compact. Shared control, card and dialog radii and text sizes are tokenized. Narrow screens preserve labels through a navigation drawer and wrap actions before sacrificing working space.

## Accessibility

All controls retain an accessible name through visible labels, `htmlFor`, or `aria-label`; labels remain associated with stable control ids. Focus is keyboard-visible. Selects support Arrow-key navigation, Enter commit, Escape cancel, and return focus to their triggers. Disabled and invalid states remain programmatically exposed. Charts retain their accessible table alternative and legend/table labels.

## Native exceptions

Native markup is implementation detail only inside a local UI wrapper or Base UI adapter. `Input type="datetime-local"` and `Input type="number"` remain because their local-time and stepping semantics are required. The descriptor wizard's `Checkbox render={<button type="button" />}` is a Base UI adapter, not feature-level raw-button styling.
## First-run layout and state cues

`GuidedAuthoringWorkspace` keeps progress and commit actions fixed around one scroll-contained active stage. Authoring panels follow the same reading order when they stack on narrow screens. Shared `Split` work areas use canvas gutters between opaque panes and become one column at 900px and below. Pane bodies retain their existing scroll ownership.

## Guided authoring

Source → definition → result is a causal story, not a requirement to show three permanent panes. Descriptor and base-metric authoring present one active decision surface at a time in a workflow-specific guided canvas. A compact recipe may preserve the choices that explain the current draft, but full source payloads, advanced controls, and authoritative result evidence do not compete for attention simultaneously.

Draft ownership stays in the route component, independent of which stage is visible. Moving between stages must not discard input or require a route transition. Feedback caused by one choice appears beside that choice; the complete exact preview belongs in the final review stage for event-based authoring. New equations present Custom formula as the first calculation choice alongside the presets. Keep that choice in the same place when switching, and put the editable formula above the list of inputs so adding metrics cannot push it off screen. Composition keeps the formula, inputs and bounded chart or table evidence together. Review owns identity and publication. Safe defaults are summarized in plain language and expose a local Change action. Where a task has genuinely different authoring modes, the mode switch stays visible and reversible: choosing Basic, Expression, or Advanced must take the operator directly to that surface without erasing the shared draft. Advanced expressions, arrays, filters, selector ordering, timestamps, scheduling, and alignment remain available without becoming part of the common path.

Descriptor Define may show the compact optional example checks beside its identity editor; full payloads are disclosed on demand. Sample acquisition is a separate dialog and never a required stage. On narrow screens the example section follows the definition in the scroll-contained work surface.

Each authoring surface has exactly one primary action for the current stage: Continue before review and Create, Save, or Publish on review. Back, lifecycle, retry, and advanced actions remain secondary. There is no browser-persisted or server-persisted draft action. Server-backed evidence identifies pending and stale states, aborts superseded work, and preserves the last valid result while a replacement is loading or has failed. Expression editors default to a compact two-line code viewport and a small syntax-highlighted result preview. One Inspect result action opens a spacious, scrollable dialog for formatted output and compatibility details, rather than stacking another permanent toolbar or explanation panel below each editor. Bounded/truncated and previous outputs remain explicitly labelled in both views; inspection cannot recover data omitted by the server preview. Expanding is an explicit operator choice, never triggered by typing or feedback. They reserve fixed space for code, compact parameter help, diagnostics, and the result. Selecting a new authoring mode is not a validation interaction: untouched empty inputs show neutral guidance, not required-field diagnostics. Required errors become visible after input interaction or an attempted save, while authoritative validation continues to block incomplete configurations. Autocomplete and cursor help remain immediate; presentation of syntax/runtime feedback waits for a short typing pause, independently of authoritative validation and save gates. Previous results remain labelled as previous, with no stale compatibility claim. Full language reference and result explanations are explicit disclosures rather than expanding prose on each keystroke. No cursor-driven help region announces every movement through an ARIA live region.

Catalog type filters are inclusive pressed chips with counts calculated after text search and before type filtering. Timestamps present a readable local date/time and short zone; technical detail exposes canonical UTC ISO and epoch seconds. Semantic status uses the named status foreground/background/border tokens. Routine actions remain direct; destructive Disable/Delete actions live under a labelled `More actions` menu with the existing confirmation dialogs.

## Reading a saved metric

The metric detail opens on **Definition**. Its name, description, value type, bucket duration, scheduling state, and compact collection signal establish what it measures before operational statistics. The definition follows the extraction order: **Match events → Extract a value → Group observations**. Source bindings show their AND/OR semantics; array row sources and event/item label scopes remain explicit. Expressions are shown verbatim in inset code surfaces. Timing policy is available in a local disclosure.

**Activity** holds the one-hour chart/table preview and hourly/daily ingest diagnostics. These do not compete with the definition on initial selection. Selecting another catalog entry returns to Definition. Both tabs use keyboard-accessible local UI primitives and preserve the existing pane scroll ownership, query permissions, and lifecycle actions.


## Review checklist

- Tokens come from `globals.css`; no named palette escapes or literal UI paint colors.
- Feature controls use local wrappers; no `NativeSelect` or raw user-facing controls.
- Controls expose labels, keyboard operation, disabled state, and visible focus.
- Status and chart color retain non-color text/icon/table signals.
- Check desktop and narrow views, reduced motion, keyboard navigation and data overflow.
- Empty, restricted and unavailable states stay distinct. The onboarding path never requires persistence of a raw event.

## Exploring the event catalog

The catalog starts across all matched descriptors. Without a descriptor,
readers with access to unclaimed samples start with those events. Explicit links
take precedence. All events includes permitted unclaimed shapes.
Matched/unclaimed and descriptor filters narrow the server query before pagination.
Rows show a compact event identity, source descriptor, and sampled time; value chips,
hashes, expiry details, and full payloads do not compete with browsing. Selecting a
row opens searchable typed fields, with raw JSON and retention details in separate tabs.
Offer measurement and counting on a selected match and descriptor creation on an unclaimed shape.
Large payloads require search before pagination. Keep selected grouping fields visible
independently of the current query and page. Render a bounded number of field controls,
and disclose field discovery limits. Preserve the complete sample for preview and raw inspection.
Search covers retained identity values, field names, and permitted descriptor names;
it does not imply an exhaustive raw-event or payload-text search. Empty results keep
search and filters available. Sample counts are catalog entries, never traffic counts.
