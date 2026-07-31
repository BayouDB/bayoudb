# Plan — Re-baseline acceptance to the control-plane console

The Phase 9 console redesign shipped its shell, catalog, wizards, and operate
views, and closed all of its implementation packages **except the acceptance
re-baseline**. This is the one remaining open work item in the project
(formerly `P9-I` in the retired execution log). It is scoped, bounded, and
independent: no other initiative depends on it, and it depends on no further
implementation — only on driving the already-shipped console through the
existing acceptance harness.

## Goal

Update the Playwright browser journeys and the component tests to the Phase 9
console DOM, then prove the live stack works end to end: ingest traffic, watch
the event catalog populate per key combination, author a metric definition
through the wizard, and query the result.

## Scope

In scope:

- Re-baselining the live browser journeys in `apps/web/integration/browser/`
  to the console DOM (left-rail shell, routed views, descriptor/metric
  wizards, catalog view).
- Re-baselining the component tests that assert console UI behavior.
- End-to-end verification against the running Compose stack.
- `just ci` plus the re-baselined journeys passing against the live stack.

Out of scope:

- New product behavior. The console shell, catalog, wizards, operate views,
  and index bindings are all shipped (see *Current verified state*). This plan
  only re-points the tests at what already exists.
- The query/Grafana phases and the AI-recommendation worker — closed.

## Current verified state

The console redesign (`P9-A` through `P9-K` except `P9-I`) is complete:

- **Key selectors** (`P9-A`): descriptors support a second selector mode —
  `expected` omitted means *key* (path present with any scalar) rather than
  *match*. Covers `bayou-core` trie resolution, the snapshot wire, the Postgres
  check constraint, control-plane validation, and the AI grounding path.
- **Event catalog** (`P9-B`/`P9-C`): `event_key_samples`
  (`ReplacingMergeTree(sampled_at)` keyed by scope kind/id/`key_hash`,
  partitioned by scope kind, carrying `key_values`) replaces the old
  `event_samples`. Engine limiter keys on `(descriptor, key_hash)` with a
  512-combination cap per descriptor. `key_hash` is the frozen SipHash-2-4
  reference construction over length-prefixed `(path, type tag, value text)`.
  Two authorized server-side reads per scope; old sample routes retired.
- **Console shell** (`P9-D`): fixed left rail, routed views (`/`, `/query`,
  `/catalog`, `/descriptors`, `/metrics`, `/suggestions`, `/keys`,
  `/settings`), one scroll-contained work surface per view, shared
  token/primitive layer. No hero, no page-length prose.
- **Views** (`P9-E`–`P9-H`): catalog view, descriptor wizard, metric wizard
  (Event → instance → extraction → review/save), and operate views (query
  console, keys, suggestions, settings).
- **Index bindings** (`P9-J` — runs before `P9-I` by design, since it changes
  the authoring DOM): a `(definition, descriptor)` association gains an
  optional `key_binding` so one key-selector descriptor can carry many
  definitions without every definition becoming a candidate for every event.
  The core acceptance fixture puts 1,000 definitions on one key-selector
  descriptor and returns exactly the 100 bound to `login`.
- **Correct authoring sequence** (`P9-K`): saved descriptor editing shows only
  persisted key/match selectors; metric authoring is Event → Extraction →
  Review & save with a value-only index dialog and no sample table.

Evidence on file: 152 web tests pass; fresh migrations, the 17-test live
Postgres/recommendation suite, Rust fmt/clippy/workspace tests, TypeScript,
ESLint, and the production build pass. The Phase 9 selectivity fixture
(1,000 definitions, exactly 100 evaluated) is green.

## Remaining work

1. **Re-baseline the live browser journeys.** The checked-in journeys still
   drive the pre-console DOM:
   - `apps/web/integration/browser/phase4-authoring.pw.ts`
   - `apps/web/integration/browser/phase6-query.pw.ts`
   - `apps/web/integration/browser/phase7-recommendations.pw.ts`

   Either update them in place to the console DOM, or add a phase-9/console
   journey and retire the phase-named scripts that no longer reflect the UI.
   The shared fixture (`apps/web/integration/full-stack-fixture.ts`) and live
   harness (`apps/web/integration/postgres.live.ts`) are already console-ready
   and should not need rework.

2. **Re-baseline the component tests** that assert authoring/query/catalog DOM,
   to the new wizards and primitive layer.

3. **Verify end to end against the live stack** (`just up`): ingest traffic,
   watch the catalog populate per key combination, author a definition through
   the wizard, and query the result.

4. Confirm `just ci` plus the re-baselined Playwright journeys pass against the
   live stack.

## Constraints and decisions

- The console design is fixed in `plan.md` — see § *Frontend / API (Next.js)*
  (Product visual language), § *Authoring Experience*, § *Data Descriptors*,
  and § *Event Sampling*. Do not re-derive; match what is shipped.
- Index bindings and the correct authoring sequence (`P9-J`/`P9-K`) are
  shipped and must be exercised by the re-baselined journeys, not reverted.
- Test-isolation convention: journeys use `BAYOU_ACCEPTANCE_PHASE=<n>` to
  phase-isolate, against ephemeral databases on the shared Compose stack. See
  `docs/testing.md`.
- Nothing is deployed anywhere (see `AGENTS.md`), so old DOM selectors can be
  removed outright rather than shimmed.

## Relevant files and components

- `apps/web/integration/browser/*.pw.ts` — live Playwright journeys.
- `apps/web/integration/full-stack-fixture.ts`, `postgres.live.ts` — shared
  live harness (console-ready).
- `apps/web/playwright.config.ts` — `testDir: ./integration/browser`,
  `testMatch: **/*.pw.ts`.
- `apps/web/components/console/**` — the console shell, wizards, primitives.
- `apps/web/lib/ui/**` — authoring model, payload paths, query browser.
- `package.json` scripts: `test:browser`, `test:acceptance`,
  `test:phase4..7`, `BAYOU_ACCEPTANCE_PHASE`.
- `plan.md` — design sections listed under *Constraints and decisions*.

## Validation status

Not started. `P9-I` is the only unchecked task in the project; everything it
depends on is shipped and green.

## Unresolved questions and blockers

None. This is purely an acceptance re-baseline — design and implementation are
settled.

## Open decision (unrelated, noted for completeness)

**Index staleness ceiling** — whether the engine should alarm or refuse rather
than run on an old index, once the index-age metric (already emitted) has a
policy attached. This is a separate decision tracked in `plan.md` § *Open
Questions*; it does not block the acceptance re-baseline.