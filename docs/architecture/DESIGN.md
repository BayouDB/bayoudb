# Control-plane visual system

## Product character

BayouDB is a dark-only operator console for a data system, not a marketing site. It uses a fixed rail, dense scroll-contained work surface, real tables, and restrained hierarchy from distinct surface fills, grouping, and spacing. Machine-readable identifiers, paths, expressions, and values use monospace. Near-black charcoal surfaces carry the console; purple marks selection and focus, moss marks successful or ready state, and burnt orange is scarce emphasis for the one primary commit action on a surface. Navigation uses a muted purple selection surface and a narrow brighter indicator. No marketing hero, page-length prose, gradient treatment, theme switch, or alternate information architecture is allowed.

## Namespace scope

A **namespace** is a stable UUID scope over logical base and derived metric definitions, owned by Postgres. It is not a tenant, not a descriptor property, not a ClickHouse key, not an engine-snapshot field, and not part of metric-version identity: descriptors stay global, metric versions stay the only series identity on the write path, and the engine is unaware namespaces exist. It scopes the control plane and, later, authorization — never physical storage.

Visually `/namespaces` is the dedicated management surface in the rail's **Shape** group. The Metrics toolbar retains one namespace scope selector beside its catalog-type toggle and search. Writers see a separated **Create namespace** action at the bottom of that selector; successful creation selects the new namespace in Metrics. A namespace name is display text and is rendered as such; the UUID stays in the URL. Where a scope is missing or gone, the surface says so in place and stays interactive rather than silently substituting another scope.

## Stack and sources of truth

Tailwind CSS v4 tokens in `apps/web/app/globals.css` are the sole visual-token source. `<html className="dark">` remains for Base UI, shadcn, and Recharts compatibility; `:root` is the single canonical dark token set. Components compose local wrappers in `apps/web/components/ui/*`, built on shadcn `base-nova`, Base UI, and Lucide. Route code owns composition and domain behavior, not primitive appearance.

## Component-selection rules

Feature modules MUST compose local `apps/web/components/ui/*` wrappers. When shadcn/Base UI lacks a needed primitive, add a local wrapper that follows `apps/web/components.json` (`base-nova`, CSS variables, Lucide); do not style a raw control or introduce another component library. Feature modules MUST NOT render `NativeSelect`, raw user-facing `button`, `checkbox`, `select`, `option`, `textarea`, dialog, or listbox elements. Native elements are allowed only inside a local UI wrapper, a Base UI `render` adapter, or an `Input` type whose browser semantics are required (currently local datetime and numeric entry).

## Color roles

Near-black charcoal surfaces layer `background`, `card`, `popover`, and `sidebar`. `foreground` and `muted-foreground` provide readable primary and secondary text. `primary` is the one burnt-orange commit-action role used for Create, Save, Publish, and Send; a route must not invent a feature-specific primary color. `secondary`, `accent`, and `control` are charcoal/purple interaction surfaces, and `ring` is the canonical purple focus role. `status-ok`, `status-warn`, `status-info`, and `status-danger` each have foreground, background, and border tokens; success uses moss and never substitutes for an action. `syntax-*` tokens color payload and expression syntax. Expression identifiers remain neutral, functions/callbacks use purple syntax emphasis, strings use the syntax-string role, and literals use the syntax-literal role; action, status, and chart colors are not syntax colors. Red is reserved for settled authoritative diagnostics, never ordinary fields or incomplete browser-parser nodes. Charts use the five `chart-*` tokens. Burnt-orange action fills use `primary`; links and inline orange emphasis use the lighter `primary-text` tint to retain text contrast on raised surfaces and popovers. Purple selection fills are deep and saturated; the focus outline is brighter only while a control is focused. Charcoal surfaces have minimal tint and retain distinct lightness levels, avoiding a pale violet wash across the workspace. Named Tailwind palette utilities are not a product-state color system.

## Surface hierarchy

The page `background` is the darkest canvas. Major work areas use an opaque `card` fill, separated by canvas gutters; their identity must be apparent without tracing a border. `surface-raised` distinguishes panel headers and supporting reference tools. `surface-inset` recesses code editors, payloads, and extracted values within a panel. `popover` sits above these work areas, and `sidebar` separates permanent navigation from the canvas. Shared Card and console Pane wrappers own panel boundaries; borders and restrained shadows reinforce the fill, rather than supplying the only separation. Do not dilute major surfaces with opacity utilities.

Guided metric authoring groups configuration in a labelled card on the left and examples in an inspector on the right. The inspector separates example selection from the selected event's output, and the Zen editor separates its editing well from its reference tools. Descriptor authoring uses the same configuration/example grouping. Independent sections receive more space than related fields, while control dimensions and scroll ownership stay compact and unchanged.

## Interaction states

Focusable controls use the shared direct-control states: control surface and input border at rest; hover border and control surface; visible ring and border on focus; muted, non-interactive disabled state; semantic danger border/ring when invalid. Buttons retain a one-pixel press translation. Popup triggers show active control state while open. Status color is never the only state signal.

## Density, radius, and type

Keep compact controls, typography, and work-surface scroll ownership. Use canvas gutters between major panes and larger gaps between independent authoring sections. Controls are dense: standard triggers are 32px and small triggers 28px. Radius is tokenized: controls use `rounded-md`, cards `rounded-lg`, popovers `rounded-xl`, list indicators `rounded-sm`, and badges remain pills. Do not add oversized display type.

## Accessibility

All controls retain an accessible name through visible labels, `htmlFor`, or `aria-label`; labels remain associated with stable control ids. Focus is keyboard-visible. Selects support Arrow-key navigation, Enter commit, Escape cancel, and return focus to their triggers. Disabled and invalid states remain programmatically exposed. Charts retain their accessible table alternative and legend/table labels.

## Native exceptions

Native markup is implementation detail only inside a local UI wrapper or Base UI adapter. `Input type="datetime-local"` and `Input type="number"` remain because their local-time and stepping semantics are required. The descriptor wizard's `Checkbox render={<button type="button" />}` is a Base UI adapter, not feature-level raw-button styling.
## First-run layout and state cues

`GuidedAuthoringWorkspace` keeps progress and commit actions fixed around one scroll-contained active stage. Authoring panels follow the same reading order when they stack on narrow screens. Shared `Split` work areas use canvas gutters between opaque panes and become one column at 900px and below. Pane bodies retain their existing scroll ownership.

## Guided authoring

Source → definition → result is a causal story, not a requirement to show three permanent panes. Descriptor and base-metric authoring present one active decision surface at a time in a workflow-specific guided canvas. A compact recipe may preserve the choices that explain the current draft, but full source payloads, advanced controls, and authoritative result evidence do not compete for attention simultaneously.

Draft ownership stays in the route component, independent of which stage is visible. Moving between stages must not discard input or require a route transition. Feedback caused by one choice appears beside that choice; the complete exact preview belongs in the final review stage for event-based authoring. Equation composition keeps inputs, formula, and bounded chart/table evidence together because arithmetic needs iterative comparison; identity and publication remain on Review. Safe defaults are summarized in plain language and expose a local Change action. Where a task has genuinely different authoring modes, the mode switch stays visible and reversible: choosing Basic, Expression, or Advanced must take the operator directly to that surface without erasing the shared draft. Advanced expressions, arrays, filters, selector ordering, timestamps, scheduling, and alignment remain available without becoming part of the common path.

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
- Rail dimensions, compact density, scroll ownership, and monospace machine data remain intact.
- No alternate theme, persistence, gradients, or information architecture was introduced.

## Exploring the event catalog

The catalog starts with one descriptor selected and a searchable, paginated list.
An All descriptors option and an All events scope support broader exploration.
Matched/unclaimed and descriptor filters narrow the server query before pagination.
Rows show a compact event identity, source descriptor, and sampled time; value chips,
hashes, expiry details, and full payloads do not compete with browsing. Selecting a
row opens an inspector with Payload and Details tabs and the relevant authoring action.
Search covers retained identity values, field names, and permitted descriptor names;
it does not imply an exhaustive raw-event or payload-text search. Empty results keep
search and filters available. Sample counts are catalog entries, never traffic counts.
