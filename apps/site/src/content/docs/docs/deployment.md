---
title: Install and verify BayouDB
description: Pick a local or Kubernetes topology, initialize storage, and verify the write and read paths.
---

| Goal | Starting point |
| --- | --- |
| Explore with realistic traffic and dashboards | [Local demo](../quickstart/) |
| Develop against empty databases | Local bootstrap below |
| Evaluate in a private cluster | Kubernetes operator with bundled databases |
| Use existing database infrastructure | Operator with external Postgres, ClickHouse, or both |

## Local stack without demo data

From the repository root with the [toolchains installed](../quickstart/#prerequisites-for-development), run:

```sh
just bootstrap
# In two separate terminals:
just dev-web
just dev-engine
```

Bootstrap brings up the Compose databases, installs web dependencies, applies metadata migrations, initializes storage, and creates the deployment administrator. It does not start the two application servers. Open the console (default port 3100); direct HTTP producers to the engine (default 8080). The separate [gRPC listener](../grpc/) defaults to loopback port 9090. Use `just status` to inspect the stack. `just down` stops the databases without removing their data.

## Connect storage

Postgres holds configuration and encrypted ClickHouse credentials. In **Settings**, the deployment administrator can set up the ClickHouse HTTP(S) connection. Bootstrap uses environment values only if no connection has been saved. Change credentials through Settings. Keep the deployment’s 32-byte, base64-encoded `BAYOU_STORAGE_ENCRYPTION_KEY` with protected backups. Losing it makes saved passwords unreadable.

The saved host, port, TLS choice and database become fixed. Validate reachability from both web and engine before saving. If storage is unconfigured, the console can still manage metadata while ingestion and analytical requests return 503.

## Private Kubernetes deployment

The operator manages the console/API and Rust engine independently. Bundled databases are **persistent single-node evaluation services**, not an HA database offering. Choose external databases if you need managed replication, failover, backups, or database upgrades.

1. Prepare Kubernetes 1.30+, Helm, persistent storage for bundled services, DNS, and TLS ingress for the **web and engine origins**. Pods must also reach those origins. Use Metrics Server if enabling CPU autoscaling.
2. Build the operator, web, and engine images from the checkout and push immutable tags to a registry the cluster can read. The public demo package serves the local trial. For a cluster, use your own versioned images and the chart in the repository.
3. Use the [install commands and Secret key reference](https://github.com/BayouDB/bayoudb/blob/main/docs/kubernetes.md) and select a [topology manifest](https://github.com/BayouDB/bayoudb/tree/main/deploy/examples). The chart installs the operator; applying a configured `BayouCluster` creates the instance.
4. Wait for readiness, not just running containers. For the example name and namespace:

   ```sh
   kubectl -n bayou wait --for=condition=Ready bayoucluster/bayou --timeout=15m
   kubectl -n bayou describe bayoucluster bayou
   ```

## Verify end to end

1. Check engine `/health` and `/ready`. Log into the web console and create separate [ingestion and query keys](../access/) in a test organization.
2. Use the [checkout example](../authoring/) with arrival time. Send the [two-event batch](../producers/#send-one-batch) after the definition reaches the engines. With only the test definition active expect two accepted events and two committed rows.
3. Discover `checkout_duration_ms` through the [Query API](../query-api/). Use `avg`, entire-range mode and no grouping. With only these two observations included the result should be **29.75 ms**.
4. Send a fresh synthetic event using the console test-event action as well. This exercises the separate web-to-engine credential and route. Check [Overview](../monitoring/) for new activity.

## Before accepting traffic

- Use TLS-terminating ingress in front of private engine listeners. Do not expose a plaintext engine or the database ports to untrusted networks. Ingress size and timeout limits must accommodate decoded batches and ClickHouse acknowledgements.
- Protect and back up Postgres, ClickHouse, and the deployment Secret together. A config-only backup is not metric history. A database volume is not a backup.
- Plan downtime for schema upgrades. A web image or migration revision change pauses both application workloads while initialization runs. On failure inspect the instance status and named Job, not just pod logs. Do not delete completed initialization Jobs as housekeeping.
- The operator retains database PVCs and generated credentials on instance deletion. Follow [scaling and recovery](../operations/) and use the [cluster runbook](https://github.com/BayouDB/bayoudb/blob/main/docs/kubernetes.md#scaling-upgrades-and-deletion) for upgrade, retry, and deletion procedures.
