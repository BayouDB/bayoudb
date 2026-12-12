---
title: Scale, upgrade and recover
description: Plan capacity, keep deployment credentials with backups and recover a failed BayouCluster initialization.
---

This runbook assumes a [Kubernetes installation](../deployment/) with a `BayouCluster` named `bayou` in namespace `bayou`. Substitute your actual names. The operator manages the applications. Your database platform owns replication, backups, failover and database upgrades.

## Establish a baseline

```sh
kubectl -n bayou get bayou,pods,jobs,pvc,hpa
kubectl -n bayou describe bayoucluster bayou
```

Record the active image tags, migration revision, Ready condition, normal rate of incoming events and committed observations, and a known query over a fixed UTC window. Keep a sanitized example of an event with a predictable result. This gives you a comparison after a change.

## Choose what to scale

[Trace the service calls](../how-it-works/#where-to-scale) to see which components handle each request.

| Symptom | First check | Action |
| --- | --- | --- |
| Engine CPU rises with steady event volume | Array lengths, matching definitions and rows per event | Narrow bindings and filters. Scale replicas if extraction is CPU-bound. |
| Acknowledgements slow down but engine CPU stays low | ClickHouse flush latency, failed groups and partitions per batch | Investigate storage pressure before adding writers. |
| Charts slow down while ingestion stays healthy | Group count, time range, query errors, web saturation | Reduce unnecessary dimensions and check database capacity. Scale web independently if needed. |
| Autoscaler reports unknown CPU | Metrics Server and pod CPU requests | Supply requests and check `kubectl -n bayou get hpa` under representative load. |

Each application chooses fixed replicas or a CPU autoscaler. Its utilization target is relative to CPU requests. Budget up to 20 Postgres connections per web replica at the maximum scale. Sampling quotas apply per engine process. Adding application replicas does not increase database capacity.

## Back up a recoverable deployment

Keep a coordinated backup of Postgres, ClickHouse, the deployment Secret, external database credentials and the cluster manifest. Postgres maps metric versions to their stored states. ClickHouse holds those states. The deployment Secret includes `BAYOU_STORAGE_ENCRYPTION_KEY`, which decrypts the saved connection password. Keep secrets in protected storage.

Test the restore in isolation before relying on it. Restore the matching credentials and databases, verify the expected instance configuration and version IDs, and compare the known historical query. Then send one new test event and read its value. A successful login checks only part of that path.

Changing the external ClickHouse bootstrap Secret does not change the saved connection. Rotate credentials through **Settings**. Host, port, TLS and database are fixed after setup. Moving data needs a separate migration. Storage encryption key rotation is unavailable.

## Upgrade the applications

1. Back up the cluster resource, databases and credentials. Follow the [operator runbook](https://github.com/BayouDB/bayoudb/blob/main/docs/kubernetes.md#scaling-upgrades-and-deletion) for CRD updates before upgrading the controller.
2. Plan downtime for a web image or `spec.migrationRevision` change. Coordinate producer buffering and retries. Use new immutable image tags or digests. An engine-only image change rolls normally unless you also request a migration.
3. Apply the updated manifest. The operator removes autoscalers, stops both workloads for offline initialization, then restores them after success.
4. Wait for **Ready**. Compare the historical query, send a new synthetic event, verify a committed write and check the dashboard. Review [ingest diagnostics](../monitoring/) for gaps or retries.

## Recover a failed initialization

```sh
kubectl -n bayou describe bayoucluster bayou
JOB=$(kubectl -n bayou get bayoucluster bayou -o jsonpath='{.status.migrationJob}')
kubectl -n bayou describe job "$JOB"
kubectl -n bayou logs "job/$JOB"
```

The applications remain stopped on failure. Identify the failed step and correct its cause, such as image access, database connectivity or missing grants. After confirming the named Job **failed**, delete only that failed Job to let the controller retry. Completed Jobs are initialization receipts. Removing one can trigger another offline initialization.

Deleting a cluster resource leaves its database PVCs and generated credentials behind. Uninstalling the operator leaves instances and the CRD. Inventory retained resources before decommissioning. The [Kubernetes guide](https://github.com/BayouDB/bayoudb/blob/main/docs/kubernetes.md) documents ownership and deletion.
