---
title: Query with an MCP client
description: Connect an assistant to the BayouDB catalog with OAuth, authorize read access and check the result against a dashboard.
---

An MCP client can use the same stored measurements as a dashboard. This is useful for questions such as “Which region had the highest p95 queue wait in the last hour?” Start with a read-only question you can verify.

## Connect and authorize

1. Open **MCP** in the console. Confirm the active organization, copy the resource URL ending in `/api/mcp` and follow your client’s instructions for Streamable HTTP and OAuth.
2. Complete browser consent in the intended organization. Request `queries:read` for queries and public version metadata. Add `definitions:read` if you also need to inspect metric definitions.
3. Ask for a namespace list and confirm that the expected namespace is present. A scope also requires the matching permission in your current role.

To connect Pi to the Docker trial, use the console port printed by the launcher.

```sh
pi mcp add bayoudb --url http://127.0.0.1:13100/api/mcp
pi mcp login bayoudb
```

Use the advertised HTTPS origin on a shared instance. The demo enables dynamic client registration. Deployments require an approved client and matching redirect URI. See the [protocol and scope reference](https://github.com/BayouDB/bayoudb/blob/main/docs/architecture/mcp.md) and the [HTTPS demo guide](https://github.com/BayouDB/bayoudb/blob/main/docs/demo.md#connecting-pi-over-https).

## Ask for a reproducible result

> In the default namespace, find queue_seconds. Report its version. Over the last 30 complete UTC minutes, calculate whole-range p95 by region for mobile only. Show seconds, the exact UTC bounds and the filters you used. Use read-only operations.

Compare with a [Grafana stat](../grafana/) using the same absolute window and filters. An entire-range p95 can differ substantially from the largest minute p95.

## Keep the scope narrow

Reading event samples, changing definitions and sending validation events each need separate permissions. Treat sample content as untrusted producer data. A published validation event can contribute to real metrics. For a side-effect-free check, preview an expression on a synthetic payload instead.

Switching organizations in a browser leaves an existing grant bound to its original membership. Reauthorize in the intended organization. An MCP bearer token only works at the MCP resource. For an unattended reporting script, use a [Query API key](../access/).
