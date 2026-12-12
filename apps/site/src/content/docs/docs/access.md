---
title: Organizations, keys, and MCP
description: Choose the right credential for producers, dashboards, people, and catalog automation.
---

An **organization** owns its event traffic, catalog, and machine keys. A **namespace** organizes base metrics and equations within that organization and can restrict a person’s access. Descriptors are organization-wide. Two teams that must not see each other’s data need separate organizations, not merely similarly named metrics in different folders.

## Choose the narrowest credential

| Caller | Destination | Credential and scope |
| --- | --- | --- |
| Producer | Engine `POST /ingest` | `byu_` ingestion key; one organization, no query access |
| Grafana or read script | Web `/api/query/v1` and discovery | `byq_` query key; read-only across its organization’s namespaces |
| Console user | Web console | Browser session for the active organization; permissions come from current role grants |
| MCP client | Web `POST /api/mcp` | OAuth bearer for this resource, bound to the consenting user and membership |
| Engine sync and console test-event publisher | Internal service endpoints | Separate deployment credentials; never issue them to a producer or dashboard |

Switching organizations changes the browser’s active session, not the organization an existing key or OAuth grant belongs to. A caller cannot override the organization by putting a different ID in the request. Don’t give a whole-organization machine key to a person who only needs one namespace.

## Give a teammate access

For a colleague who only needs charts, grant `queries:read` on the intended namespaces through **Roles**. Add `definitions:read` if they should also inspect the catalog. Check access with their own session. A dashboard backed by a shared query key uses that key’s organization-wide access, so restrict access to the datasource in Grafana as well.

An organization administrator can invite a teammate under **Members** and assign a role. Share the invitation link privately: links expire after seven days and no invitation email is sent. Grant catalog sample access separately from metric query access; raw event examples can contain information absent from aggregate results. The deployment administrator, not each organization administrator, controls shared storage.

Try `just demo --saas --local` with the [developer tools](../quickstart/#prerequisites-for-development) in a demo checkout to explore two customer organizations. Use the separately printed account links or different browser profiles to see the same metric names backed by different customer data.

## Replace a machine key

1. Open **Ingestion keys** and use **Create key** for a producer or **Query keys → Create query key** for a dashboard. Name the replacement separately. Save the full key when shown. Use one key per consumer so you can retire it independently.
2. Move the consumer to the new key. For a query key, test metadata discovery or Grafana **Save & test**. For an ingestion key, wait for a snapshot refresh and check the producer’s next acknowledged write.
3. Revoke the old key after verifying the replacement. Query revocation applies on the next request. Ingestion keys travel with the engine snapshot, so verify that **every replica** has refreshed. A replica stuck on an old snapshot can still accept the old key.

## Connect an MCP client

[Authorize the MCP client](../mcp/) in the intended organization. Grant read scopes first. Publishing a validation event performs a real write and needs separate permission.
