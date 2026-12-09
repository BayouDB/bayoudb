---
title: Organizations, keys, and MCP
description: Choose the right credential for producers, dashboards, people, and catalog automation.
---

An **organization** owns its event traffic, catalog, and machine keys. A **namespace** organizes base metrics and equations within that organization and can restrict a person’s access. Descriptors are organization-wide. Two teams that must not see each other’s data need separate organizations, not merely similarly named metrics in different folders.

## Credentials are not interchangeable

| Caller | Destination | Credential and scope |
| --- | --- | --- |
| Producer | Engine `POST /ingest` | `byu_` ingestion key; one organization, no query access |
| Grafana or read script | Web `/api/query/v1` and discovery | `byq_` query key; read-only across its organization’s namespaces |
| Console user | Web console | Browser session for the active organization; permissions come from current role grants |
| MCP client | Web `POST /api/mcp` | OAuth bearer for this resource, bound to the consenting user and membership |
| Engine sync and console test-event publisher | Internal service endpoints | Separate deployment credentials; never issue them to a producer or dashboard |

Switching organizations changes the browser’s active session, not the organization an existing key or OAuth grant belongs to. A caller cannot override the organization by putting a different ID in the request. Don’t give a whole-organization machine key to a person who only needs one namespace.

## Give a teammate access

An organization administrator can invite a teammate under **Members** and assign a role. Share the invitation link privately: links expire after seven days and no invitation email is sent. Grant catalog sample access separately from metric query access; raw event examples can contain information absent from aggregate results. The deployment administrator, not each organization administrator, controls shared storage.

Try `just demo --saas --local` in a demo checkout to explore two customer organizations. Use the separately printed account links or different browser profiles to see the same metric names backed by different customer data.

## Connect an MCP client

Use the console’s **MCP** page for the resource URL and client setup. For Pi on the same machine as `just demo --local`:

```sh
pi mcp add bayoudb --url http://127.0.0.1:3100/api/mcp
pi mcp login bayoudb
```

Complete browser consent in the intended organization. Start with metadata/query scopes for exploration. Reading samples, editing definitions, and publishing a validation event require distinct grants; each action also checks the person’s current Bayou permissions. Treat sample text as producer data, not instructions.

Use the advertised HTTPS public origin for a deployment. The demo allows dynamic client registration; ordinary deployments do not. Configure an approved client and exact redirect URI instead of weakening TLS or reusing a query key. See the [MCP protocol and scope table](https://github.com/BayouDB/bayoudb/blob/main/docs/architecture/mcp.md) and the [demo certificate instructions](https://github.com/BayouDB/bayoudb/blob/main/docs/demo.md#connecting-pi-over-https).
