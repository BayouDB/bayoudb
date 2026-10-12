# Event catalog exploration

## Goal and scope

Replace the first-200, page-local facet wall with server search and pagination,
compact event identities, and a focused inspector. One descriptor stays selected
by default; All descriptors and All events support broader exploration.

## Verified implementation

- Metadata-only, tenant- and permission-scoped search before pagination.
- Alphabetical identity previews with unique scope/key cursor tie-breakers; 50 rows/page.
- Searchable descriptor picker, explicit refresh, and no polling of populated lists.
- Payloads load only on selection; exact deep links work beyond page one.
- Inspector separates Payload from Identity & retention; mobile opens the detail alone.
- Existing sampling caps, retained sample identity, and archive behavior are unchanged.
- Durable design: docs/architecture/events.md and DESIGN.md.

## Validation

Full web unit/UI suite passed. Live tests cover 50,000 identities, tenant and scope
isolation, latest-state expiry, pagination, and bounded previews. Chromium verified
desktop and phone layouts and the real search, selection, and deep-link paths.
Typecheck passed; ESLint reported only the existing TanStack/React Compiler warning.

## Delivery

Implementation complete. All 946 web tests passed; the final ordering change also
passed the live 50,000-entry suite, component tests, typecheck, and targeted lint.
No migrations or sampling configuration changes are required.
