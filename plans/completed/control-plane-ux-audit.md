# Control-plane UX audit and improvements

## Goal

Audit the reachable BayouDB control-plane UI in the real demo browser, implement justified UX, accessibility, responsiveness, performance, state-feedback, and information-architecture improvements, and verify the affected workflows at desktop and narrow viewports.

## Shipped state

- Audited every reachable console route plus login and the descriptor/metric creation entry points at desktop and 390×844 against live demo data.
- Replaced native confirmations with a focus-trapped, keyboard-operable confirmation dialog and grouped destructive row actions under an accessible More actions menu.
- Restored focus after dialogs and menus, including namespace and metric-index workflows.
- Made split views collapse consistently, contained console scrolling to the viewport, removed narrow rail clipping, and fixed connected-client card overflow.
- Reduced query-table DOM work with 100-row pagination, formatted measurements and chart timestamps for readability, and removed the duplicate query action.
- Clarified overview metric counts, used full local timestamps where precision matters, and hid the inapplicable password-change link for the environment-managed deployment administrator.
- Made equation authoring IDs work on the trusted-LAN HTTP demo instead of relying on secure-context-only `crypto.randomUUID()`.
- Replaced the inline one-time ingestion-key warning with a focused create/reveal dialog, copy feedback, accidental-dismissal protection, and narrow-screen support.

## Validation

- Real-browser sweeps covered `/`, `/query`, `/catalog`, `/descriptors`, `/metrics`, `/namespaces`, `/suggestions`, `/keys`, `/settings`, `/mcp`, `/users`, and `/roles`, plus `/login` and reachable create flows.
- Desktop and 390×844 checks found no document-level horizontal or vertical overflow after the fixes; dense data tables retain intentional contained horizontal scrolling.
- Keyboard checks covered menu Escape behavior, dialog cancel/Escape behavior, and focus restoration. Destructive operations were opened and canceled rather than committed.
- The equation input and ingestion-key create/copy/reveal flows were exercised end to end on the HTTP demo origin at desktop and 390×844; temporary verification keys were revoked afterward.
- `bun test --preload ./test-preload.dom.ts`: 819 passed, 0 failed.
- `bun run typecheck`: passed.
- `bun run lint`: passed with 0 errors and 52 existing warnings.
- `bun run build`: passed with the required local build-time environment.
- `git diff --check`: passed.

## Remaining limitations

- The metric wizard repeats its blocked prerequisite in both the alert and wizard status; this is low impact and was left unchanged.
- Manual screen-reader testing was not performed; semantic structure, labels, keyboard operation, focus management, and live error behavior were inspected in-browser and covered where practical by component tests.

## Relevant files

- `apps/web/app/(console)/layout.tsx`
- `apps/web/components/console/confirmation-dialog.tsx`
- `apps/web/components/console/more-actions-menu.tsx`
- `apps/web/components/console/data-table.tsx`
- `apps/web/components/console/primitives.tsx`
- `apps/web/components/console/query-console.tsx`
- `apps/web/components/console/settings-view.tsx`
- `apps/web/components/console/ingestion-keys-view.tsx`
- `apps/web/lib/ui/client-id.ts`
- `apps/web/lib/ui/clipboard.ts`
- `apps/web/lib/ui/query-browser.ts`
- `apps/web/lib/ui/time.ts`
