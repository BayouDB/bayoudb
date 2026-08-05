## Goal

Keep descriptor-owned timestamp defaults and nullable metric overrides while adding the first-run onboarding exception: a descriptor grounded in an explicit transient test event may preselect one strictly observed timestamp field.

## Current verified state

- Descriptors own a required timestamp policy; metric versions store a nullable override and inherit only an identical common descriptor default.
- The control plane resolves one effective policy before snapshot serialization, preserving snapshot schema v2 and one engine evaluation per definition.
- General new descriptors default to arrival time. Timestamp storage/wire identities, failure-policy semantics, versioning rules, and the no-magnitude-inference rule remain unchanged.

## Remaining work

- In `source=test-event&onboarding=1`, inspect the transient event for a conservative timestamp recommendation: canonical leaf name plus strict timezone-bearing RFC 3339 string.
- Prefer exact `timestamp`, then payload order; never infer numeric epoch units.
- Preselect the observed ISO 8601 field only for that first-run path. If none is safe, keep arrival time without a Recommended badge.
- Add focused component and browser coverage while preserving general create/edit behavior.

## Constraints

- Canonical names: `timestamp`, `eventTime`, `event_time`, `occurredAt`, `occurred_at`.
- Field parsing fallback copy is `Fall back to arrival time`.
- Timestamp source/path/encoding changes retain their existing identity/versioning behavior; failure-policy-only changes remain non-breaking.
- No engine, ClickHouse row, snapshot schema, or database migration change.

## Relevant files

- `apps/web/components/console/descriptor-wizard-view.tsx`
- `apps/web/lib/db/timestamps.ts`
- `apps/web/lib/validation/timestamp-source.ts`

## Validation status

Descriptor-default inheritance and override precedence are implemented and previously verified. The first-run recommendation exception remains open.

## Blockers

None.
