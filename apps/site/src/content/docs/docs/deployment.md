---
title: Run BayouDB
description: Pick a local or Kubernetes topology, initialize storage, and verify the write and read paths.
---

| Goal | Starting point |
| --- | --- |
| Explore with realistic traffic and dashboards | [Local demo](../quickstart/) |
| Develop against empty databases | Local bootstrap below |
| Evaluate in a private cluster | Kubernetes operator with bundled databases |
| Use existing database infrastructure | Operator with external Postgres, ClickHouse, or both |

## Local stack without demo data

From the repository root with the [toolchains installed](../quickstart/#1-start-the-demo), run:

```sh
just bootstrap
# In two separate terminals:
just dev-web
just dev-engine
```

Bootstrap brings up the Compose databases, installs web dependencies, applies metadata migrations, initializes storage, and creates the deployment administrator. It does not start the two application servers. Open the console (default port 3100); direct producers to the engine (default 8080). Use `just status` to inspect the stack. `just down` stops the databases without removing their data.

**Storage ownership:** Postgres holds configuration and encrypted ClickHouse credentials. In **Settings**, the deployment administrator can set up the ClickHouse HTTP(S) connection. Authoring can work before storage is configured; ingestion and analytical reads cannot. Bootstrap environment values seed an absent connection, not an override of a saved one. Change credentials through Settings. Keep the deployment’s 32-byte, base64-encoded `BAYOU_STORAGE_ENCRYPTION_KEY` with protected backups; losing it makes saved passwords unreadable.

## Private Kubernetes deployment

The operator manages the console/API and Rust engine independently. Bundled databases are **persistent single-node evaluation services**, not an HA database offering. Choose external databases if you need managed replication, failover, backups, or database upgrades.

1. Prepare Kubernetes 1.30+, Helm, persistent storage for bundled services, DNS, and TLS ingress for the **web and engine origins**. Pods must also reach those origins. Use Metrics Server if enabling CPU autoscaling.
2. Build the operator, web, and engine images from the checkout and push immutable tags to a registry the cluster can read. There is no published Bayou image release or chart repository to pull these from.
3. Use the [install commands and Secret key reference](https://github.com/BayouDB/bayoudb/blob/main/docs/kubernetes.md) and select a [topology manifest](https://github.com/BayouDB/bayoudb/tree/main/deploy/examples). The chart installs the operator; applying a configured `BayouCluster` creates the instance.
4. Wait for readiness, not just running containers. For the example name and namespace:

   ```sh
   kubectl -n bayou wait --for=condition=Ready bayoucluster/bayou --timeout=15m
   kubectl -n bayou describe bayoucluster bayou
   ```

**Verify end to end:** log in, configure a descriptor and metric, send an event through the engine’s HTTPS ingress, and read a point through the web API. Also try the console test-event action; it exercises the web-to-engine path. A working login alone proves neither path.

## Operational boundaries

- Use TLS-terminating ingress in front of private engine listeners. Do not expose a plaintext engine or the database ports to untrusted networks. Ingress size and timeout limits must accommodate decoded batches and ClickHouse acknowledgements.
- Protect and back up Postgres, ClickHouse, and the deployment Secret together. A config-only backup is not metric history. A database volume is not a backup.
- Plan downtime for schema upgrades. A web image or migration revision change pauses both application workloads while initialization runs. On failure inspect the instance status and named Job, not just pod logs. Do not delete completed initialization Jobs as housekeeping.
- The operator retains database PVCs and generated credentials on instance deletion. Use the [cluster runbook](https://github.com/BayouDB/bayoudb/blob/main/docs/kubernetes.md#scaling-upgrades-and-deletion) for upgrade, retry, and deletion procedures.
