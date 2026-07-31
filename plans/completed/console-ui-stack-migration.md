# Console UI stack migration

## Outcome

The BayouDB control-plane console now uses Tailwind CSS v4 and shadcn/ui (Base UI), with TanStack Query/Table, React Hook Form + Zod, Recharts, and Lucide. The legacy global console stylesheet and bespoke UI primitives were removed. The visual system is the stock neutral dark shadcn theme; routed views retain the fixed rail and one-scroll-surface structure.

## Notable decisions

- Catalogs refresh while the metric index dialog is open, so asynchronously retained payloads become selectable without reopening the wizard.
- Suggestion drafts apply after React Hook Form subscriptions are ready; saving an accepted metric suggestion invalidates the suggestions query.
- Suggestions always refetch on mount because evidence may expire between visits.
- Browser journeys select portal-mounted dialogs by accessible role/name.

## Verification

- `bun run typecheck` — passed.
- `bun run lint` — passed with two existing React Compiler compatibility warnings from TanStack Table and React Hook Form.
- `bun run build` — passed.
- `bun run test:acceptance` — passed: 17 integration tests plus Phase 4–7 browser journeys.
