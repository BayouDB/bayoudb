# Control-plane visual system

## Product character

BayouDB is a dark-only operator console for a data system, not a marketing site. It uses a fixed rail, dense scroll-contained work surface, real tables, and restrained hierarchy from spacing and borders. Machine-readable identifiers, paths, expressions, and values use monospace. Orange is scarce emphasis for metric creation, focus, and the active navigation marker; purple is reserved for Equation creation. Neither fills an entire navigation row. No marketing hero, page-length prose, gradient treatment, theme switch, or alternate information architecture is allowed.

## Namespace scope

A **namespace** is a stable UUID scope over logical base and derived metric definitions, owned by Postgres. It is not a tenant, not a descriptor property, not a ClickHouse key, not an engine-snapshot field, and not part of metric-version identity: descriptors stay global, metric versions stay the only series identity on the write path, and the engine is unaware namespaces exist. It scopes the control plane and, later, authorization — never physical storage.

Visually `/namespaces` is the dedicated management surface in the rail's **Shape** group. The Metrics toolbar retains one namespace scope selector beside its catalog-type toggle and search. Writers see a separated **Create namespace** action at the bottom of that selector; successful creation selects the new namespace in Metrics. A namespace name is display text and is rendered as such; the UUID stays in the URL. Where a scope is missing or gone, the surface says so in place and stays interactive rather than silently substituting another scope.

## Stack and sources of truth

Tailwind CSS v4 tokens in `apps/web/app/globals.css` are the sole visual-token source. `<html className="dark">` remains for Base UI, shadcn, and Recharts compatibility; `:root` is the single canonical dark token set. Components compose local wrappers in `apps/web/components/ui/*`, built on shadcn `base-nova`, Base UI, and Lucide. Route code owns composition and domain behavior, not primitive appearance.

## Component-selection rules

Feature modules MUST compose local `apps/web/components/ui/*` wrappers. When shadcn/Base UI lacks a needed primitive, add a local wrapper that follows `apps/web/components.json` (`base-nova`, CSS variables, Lucide); do not style a raw control or introduce another component library. Feature modules MUST NOT render `NativeSelect`, raw user-facing `button`, `checkbox`, `select`, `option`, `textarea`, dialog, or listbox elements. Native elements are allowed only inside a local UI wrapper, a Base UI `render` adapter, or an `Input` type whose browser semantics are required (currently local datetime and numeric entry).

## Color roles

Aubergine surfaces layer `background`, `card`, `popover`, and `sidebar`. `foreground` and `muted-foreground` provide readable primary and secondary text. `primary` is scarce orange emphasis for metric creation; `equation-action` is the only purple action role, reserved for Equation creation. `secondary`, `accent`, and `control` are neutral-violet interaction surfaces. `status-ok`, `status-warn`, `status-info`, and `status-danger` each have foreground, background, and border tokens. `syntax-*` tokens color payload syntax. Charts use the five `chart-*` tokens. Named Tailwind palette utilities are not a product-state color system.

## Interaction states

Focusable controls use the shared direct-control states: control surface and input border at rest; hover border and control surface; visible ring and border on focus; muted, non-interactive disabled state; semantic danger border/ring when invalid. Buttons retain a one-pixel press translation. Popup triggers show active control state while open. Status color is never the only state signal.

## Density, radius, and type

Keep existing compact spacing, pane dimensions, typography, and work-surface scroll ownership. Controls are dense: standard triggers are 32px and small triggers 28px. Radius is tokenized: controls use `rounded-md`, cards `rounded-lg`, popovers `rounded-xl`, list indicators `rounded-sm`, and badges remain pills. Do not add oversized display type.

## Accessibility

All controls retain an accessible name through visible labels, `htmlFor`, or `aria-label`; labels remain associated with stable control ids. Focus is keyboard-visible. Selects support Arrow-key navigation, Enter commit, Escape cancel, and return focus to their triggers. Disabled and invalid states remain programmatically exposed. Charts retain their accessible table alternative and legend/table labels.

## Native exceptions

Native markup is implementation detail only inside a local UI wrapper or Base UI adapter. `Input type="datetime-local"` and `Input type="number"` remain because their local-time and stepping semantics are required. The descriptor wizard's `Checkbox render={<button type="button" />}` is a Base UI adapter, not feature-level raw-button styling.
## First-run layout and state cues

`WizardWorkspace` is the shared authoring layout: narrow controls and one mounted evidence pane that is sticky and independently scrollable on desktop, then becomes the existing disclosure on narrow screens. `Split` callers that opt into `collapseBelow="console"` become one column at 900px and below, with top borders and reading order preserved.

Catalog type filters are inclusive pressed chips with counts calculated after text search and before type filtering. Timestamps present a readable local date/time and short zone; technical detail exposes canonical UTC ISO and epoch seconds. Semantic status uses the named status foreground/background/border tokens. Routine actions remain direct; destructive Disable/Delete actions live under a labelled `More actions` menu with the existing confirmation dialogs.


## Review checklist

- Tokens come from `globals.css`; no named palette escapes or literal UI paint colors.
- Feature controls use local wrappers; no `NativeSelect` or raw user-facing controls.
- Controls expose labels, keyboard operation, disabled state, and visible focus.
- Status and chart color retain non-color text/icon/table signals.
- Rail dimensions, compact density, scroll ownership, and monospace machine data remain intact.
- No alternate theme, persistence, gradients, or layout redesign was introduced.
