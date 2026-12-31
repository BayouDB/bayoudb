# Tenant isolation

This is the implemented tenant boundary for single-organization self-hosted installs
and shared-infrastructure multi-organization deployments.

## Identity and authorization

A Better Auth organization is one Bayou tenant. Users and credentials are global;
membership and Bayou role grants are tenant-specific. Namespaces remain subdivisions
of a tenant, never substitutes for tenant isolation. An Administrator grant applies
only to its tenant. The environment-managed deployment administrator alone controls
deployment-wide identity and storage administration.

Browser sessions select an active organization. Every request verifies current
membership and loads current tenant role grants. Removing membership takes effect
on the next request. Single-tenant installs provision one default organization and
select it automatically; the same authorization checks apply in both modes.

MCP authorization grants bind to one organization when authorized. Refreshing a
grant or switching a browser session cannot change that binding. Consent and tokens
also bind the membership ID: removing and later re-adding a person cannot revive an
old grant. Switching rotates the browser session and clears all client caches. Query and ingestion
keys also belong to exactly one tenant. Client-supplied tenant identifiers never
override a credential's tenant. Public ingestion does not accept browser or MCP
credentials.

## Control plane

Tenant-owned metadata has a required tenant ID. Names, default namespaces, roles,
and singleton settings are unique within a tenant. Associations cannot reference
parents from another tenant. Global authentication tables remain separate from
tenant catalogs.

Tenant operations execute in an explicit request scope. PostgreSQL row-level
security provides a second boundary under a restricted, non-owner, non-BYPASSRLS
role. Tenant selection is transaction-local and cannot leak through pooled
connections. Unscoped application catalog access fails closed. Privileged access
is reserved for authentication, tenant provisioning, and engine snapshot assembly.

## Data plane

The shared engine atomically installs tenant-specific descriptor resolvers,
definition indexes, and sample settings. A producer key resolves exactly one
tenant snapshot before body parsing. Identical descriptors in different tenants
must never cause cross-tenant extraction. Validation ingestion carries an explicit
tenant only after authenticating the private control-plane credential.

Metrics and samples carry the authenticated tenant ID through staging tables,
materialized views, aggregation, and reads. Sample identity includes tenant scope.
Every metric, activity, and sample query binds the trusted tenant as a typed
parameter. Label encoding, label hashes, and sketch accuracy remain unchanged.

The initial storage connection remains deployment-owned. Tenant administrators
cannot change shared storage credentials or destinations.

## ClickHouse decisions

Workload: observability, append-heavy metric aggregates and bounded raw samples;
queries select one tenant and a time range. Keep the existing tenant-leading
metric sort key and time-based partitions. Do not partition by tenant.

This workload-specific choice is **derived**, with high confidence, from
`schema-pk-prioritize-filters`, `schema-pk-filter-on-orderby`,
`schema-partition-low-cardinality`, and `decision-partitioning-timeseries`.
Sources: [primary keys](https://clickhouse.com/docs/best-practices/choosing-a-primary-key)
and [partitioning](https://clickhouse.com/docs/en/engines/table-engines/mergetree-family/custom-partitioning-key).
Validation requires two tenants with identical event selectors and labels, proving
separate extraction, aggregates, sample catalogs, and denied cross-tenant reads.

## Release gate

Organization creation alone is not multi-tenancy. Release requires verified
isolation across browser, REST, MCP, producer keys, catalog associations, retained
samples, and query results, including membership revocation and concurrent requests.
There are no deployed consumers; internal contracts change together without dual
formats or legacy authentication fallbacks.

## Provisioning and operation

Run the Postgres migrations before starting the new web/engine pair. The migration
identity needs permission to create the restricted `bayou_tenant` role and grant
membership to the application database identity. `withTenant` always sets that role
inside a transaction, even when local development uses a superuser connection.
RLS policies, column grants, and composite tenant foreign keys are maintained in
SQL migrations; Drizzle snapshots do not model those manual security constraints.
Migration 0022 invalidates old browser sessions and OAuth grants, backfills existing
metadata into `default`, and migration 0023 binds OAuth lineage to membership.

Fresh ClickHouse setup uses storage schema version 3. For existing local databases,
stop ingestion and run `just storage-migrate`; it applies the tenancy cutover and
publishes the validated storage revision. `just demo` performs this automatically
before starting the web and engine. Snapshot schema 5 and the new row formats must
be deployed together.
Shared storage remains configured once by the deployment administrator.

`auth:bootstrap` creates the default organization and its administrator membership
idempotently. Organization creation is not available in the signed-in console.
Customers create their initial organization at signup; existing customers cannot
create additional organizations. The authenticated organization-creation API is
restricted to the deployment administrator for provisioning, including demo setup.
Creation provisions a default namespace, Administrator role, and sampling settings.
The console shows the organization name directly for users with one membership;
the switcher appears only when the user has multiple memberships. Invitations
remain the explicit way for an existing customer to join another organization.
Creation takes only an organization name. The server derives an internal URL-safe
slug with the organization's UUID suffix, so duplicate names and non-Latin names
work without asking users to choose an identifier.

Public `/signup` creates a local identity, organization, Administrator membership,
default namespace, sampling settings, and browser session atomically. The owner lands on the overview to set up the first metric. Existing
accounts sign in to their existing organization. Signup never attaches a
new password to an existing identity. `BAYOU_SIGNUP_ENABLED=false` disables public
signup for private installs; invitations remain available. Signup and new-account
invitation forms require matching password confirmation before submitting; existing
account sign-in asks only for the current password.

`/users` is the selected organization's Members screen: local role assignments,
invitation links, pending invitations, and membership removal. Administrators invite
an email with explicit local roles. Invitations expire after seven days, are
single-use and revocable, and store only a SHA-256 token digest. The link carries
the secret in a URL fragment; preview and acceptance send it in POST bodies.
Acceptance creates a credential for a new person, or verifies the existing
person's password under the shared login throttle before adding membership. It
never changes an existing password or replaces existing membership roles. Roles
and the inviter's current Administrator authority are rechecked on acceptance.
Invitation creation and acceptance are atomic; deleted roles invalidate the grant.
Links are copied and shared by the administrator; email delivery is not configured.

`/admin/users` is a separate platform administration shell. Only the environment
administrator can list identities across organizations, disable/reactivate accounts,
reset passwords, or revoke global sessions. These actions use `/api/platform/users`;
organization admins cannot call them. Platform visibility does not implicitly add
membership to customer organizations. Organization removal revokes access only to
that organization; it does not disable the person's shared login.

Create organization query credentials under Keys. Only SHA-256 digests are stored;
the secret appears once. Revocation applies on the next request without a restart.
Producer-key changes propagate through engine snapshot polling. `just demo` seeds
its generated Grafana key into the default organization's key table. It also provisions
a regular producer key for the default organization, keeps it in private demo state,
and prints it with the ingest endpoints after the engine has loaded it.

Email delivery, email verification for public signup, SSO, billing, usage quotas, tenant deletion, and dedicated
per-organization infrastructure are outside this implementation. Organizations share
process and storage capacity; this boundary isolates data, not resource consumption.

## SaaS demo scenario

`just demo --saas` adds two customer organizations, one customer administrator per
organization, and a read-only analyst with membership in both. Demo provisioning
uses the existing authenticated organization, user, role, and key APIs. Customer
sessions have ordinary tenant authorization; no demo access bypass is introduced.
Organizations receive matching metric names but distinct event values and credentials.
The deployment administrator and the default-tenant Grafana dashboard remain operator
surfaces. Demo identities and credentials persist in private local demo state so
restarting does not accumulate users or keys. This simulates customer accounts using the same invitation acceptance flow; billing,
SSO, and email delivery remain outside the demo.
