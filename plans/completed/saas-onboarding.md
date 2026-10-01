# SaaS onboarding and membership

Shipped organization signup, atomic account/organization/session provisioning,
seven-day invitation links for new and existing accounts, one tenant-local Members
screen, and a separate platform user directory with global identity controls.
Authenticated users can create additional organizations. The demo now provisions
through invitation acceptance; direct account attachment is removed.

Durable contract: `docs/architecture/tenancy.md`. Public signup can be disabled with
`BAYOU_SIGNUP_ENABLED=false`. Email delivery/verification and billing are deferred.
Postgres migration: `0024_saas_onboarding.sql`.

Validated: full web unit/UI suite, TypeScript, lint (existing warnings only), isolated
Postgres onboarding and tenant isolation, full ingestion/query isolation, and
Chromium onboarding, switching/cache clearing, SaaS demo, and RBAC journeys.
