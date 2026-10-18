import "server-only";
import { eq, sql } from "drizzle-orm";
import { getSystemDb, type Database } from "../db/client";
import { snapshotState, storageConnections } from "../db/schema";
import { ApplicationError } from "../errors/application-error";
import { readStorageConnection, readStorageView } from "./store";
import {
  inspectStorage,
  STORAGE_SCHEMA,
  STORAGE_SCHEMA_VERSION,
} from "./provision";
import type { ConnectionInput } from "./types";
import { connectionUrl } from "./validation";

const backup = "event_key_samples_before_tenancy";

/** Offline only: callers must stop ingestion until the cutover is complete. */
export async function migrateTenantStorage(
  input: ConnectionInput,
  fetcher: typeof fetch = fetch,
) {
  async function query(statement: string): Promise<string> {
    const url = new URL(connectionUrl(input));
    url.searchParams.set("database", input.database);
    url.searchParams.set("max_execution_time", "120");
    url.searchParams.set("wait_end_of_query", "1");
    url.searchParams.set("async_insert", "0");
    try {
      const response = await fetcher(url, {
        method: "POST",
        body: statement,
        redirect: "error",
        headers: {
          authorization: `Basic ${Buffer.from(`${input.username}:${input.password}`).toString("base64")}`,
        },
        signal: AbortSignal.timeout(125_000),
      });
      if (!response.ok || response.headers.has("x-clickhouse-exception-code")) {
        await response.body?.cancel();
        throw new Error();
      }
      return (await response.text()).trim();
    } catch {
      throw new ApplicationError(
        "storage_unavailable",
        "ClickHouse schema upgrade failed; keep ingestion stopped and retry storage-migrate after checking connectivity and DDL privileges",
      );
    }
  }
  const exists = async (table: string) =>
    (await query(`EXISTS TABLE ${table}`)) === "1";
  const tenantColumn = async (table: string) =>
    (await query(
      `SELECT count() FROM system.columns WHERE database = currentDatabase() AND table = '${table}' AND name = 'tenant_id'`,
    )) === "1";

  // A preserved source makes the table rebuild resumable after any DDL/copy failure.
  const samplesExist = await exists("event_key_samples");
  const backupExists = await exists(backup);
  if (!samplesExist && !backupExists)
    throw new ApplicationError(
      "conflict",
      "Retained sample table is missing; restore it before upgrading",
    );
  if (samplesExist && !(await tenantColumn("event_key_samples"))) {
    if (backupExists)
      throw new ApplicationError(
        "conflict",
        "Both old sample tables exist; resolve the interrupted migration before upgrading",
      );
    await query(`RENAME TABLE event_key_samples TO ${backup}`);
  }
  await query(
    STORAGE_SCHEMA.find((object) => object.name === "event_key_samples")!.sql,
  );
  if (await exists(backup)) {
    await query(`INSERT INTO event_key_samples
      SELECT 'default', sample_scope_kind, sample_scope_id, key_hash, key_values, sampled_at, sample_id, payload, expires_at
      FROM ${backup}
      WHERE sample_id NOT IN (SELECT sample_id FROM event_key_samples WHERE tenant_id = 'default')`);
  }
  await query("DROP VIEW IF EXISTS mv_metrics_ingest");
  await query("DROP VIEW IF EXISTS mv_metrics_ingest_strings");
  await migrateStringAnalytics(input, fetcher);
  await query("ALTER TABLE metrics MODIFY COLUMN tenant_id REMOVE DEFAULT");
  await query(
    "ALTER TABLE metrics_ingest ADD COLUMN IF NOT EXISTS tenant_id LowCardinality(String) FIRST",
  );
  await query(
    "ALTER TABLE metrics_ingest_strings ADD COLUMN IF NOT EXISTS tenant_id LowCardinality(String) FIRST",
  );
  for (const object of STORAGE_SCHEMA.filter((object) => object.name === "ingest_summary" || object.name === "metric_summary" || object.name === "event_archive" || object.target))
    await query(object.sql);
  const checked = await inspectStorage(input, false, fetcher);
  if (checked.missingObjects.length)
    throw new ApplicationError(
      "conflict",
      "ClickHouse schema is incomplete after upgrade",
    );
  // Only discard the preserved source once all destination objects validate.
  await query(`DROP TABLE IF EXISTS ${backup}`);
}

export async function migrateStorage(database: Database = getSystemDb()) {
  return database.transaction(async (tx) => {
    // Share the setup lock with Settings: never migrate a stale credential revision.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(718215901)`);
    const current = await readStorageView(tx);
    const connection = await readStorageConnection(tx);
    if (!current || !connection)
      throw new ApplicationError(
        "storage_not_configured",
        "Run storage-bootstrap before storage-migrate",
      );
    const input: ConnectionInput = {
      ...current,
      password: connection.password,
    };
    if (current.schemaVersion === STORAGE_SCHEMA_VERSION) {
      const checked = await inspectStorage(input);
      if (checked.missingObjects.length)
        throw new ApplicationError(
          "conflict",
          "ClickHouse schema is incomplete; restore missing objects before starting ingestion",
        );
      return { upgraded: false };
    }
    if (![1, 2, 3, 4].includes(current.schemaVersion))
      throw new ApplicationError(
        "conflict",
        "No supported upgrade exists for the saved storage schema version",
      );
    if (current.schemaVersion === 1) await migrateTenantStorage(input);
    else {
      await migrateStringAnalytics(input);
      await inspectStorage(input, true);
    }
    await tx
      .update(storageConnections)
      .set({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        revision: current.revision + 1,
      })
      .where(eq(storageConnections.id, current.id));
    await tx
      .update(snapshotState)
      .set({ snapshotVersion: sql`${snapshotState.snapshotVersion} + 1` })
      .where(eq(snapshotState.singleton, true));
    return { upgraded: true };
  });
}

/** Add empty states without claiming that historical observations were captured. */
export async function migrateStringAnalytics(input: ConnectionInput, fetcher: typeof fetch = fetch) {
  const metrics = STORAGE_SCHEMA.find(object => object.name === "metrics")!;
  const statements = metrics.columns!.filter(column => ["str_count", "str_top", "str_set", "str_analytics_complete"].includes(column.name))
    .map(column => `ALTER TABLE metrics ADD COLUMN IF NOT EXISTS ${column.name} ${column.type}${column.default ? ` DEFAULT ${column.default}` : ""}`);
  statements.push("DROP VIEW IF EXISTS mv_metrics_ingest_strings");
  // The v1 tenant migration creates this view after adding tenant_id.
  const url = new URL(connectionUrl(input));
  url.searchParams.set("database", input.database);
  url.searchParams.set("max_execution_time", "30");
  url.searchParams.set("wait_end_of_query", "1");
  for (const statement of statements) {
    const response = await fetcher(url, { method: "POST", body: statement, redirect: "error",
      headers: { authorization: `Basic ${Buffer.from(`${input.username}:${input.password}`).toString("base64")}` }, signal: AbortSignal.timeout(35_000) });
    if (!response.ok || response.headers.has("x-clickhouse-exception-code")) {
      await response.body?.cancel();
      throw new ApplicationError("storage_unavailable", "String analytics upgrade failed; keep ingestion stopped and retry storage-migrate");
    }
    await response.body?.cancel();
  }
  // inspectStorage / migrateTenantStorage recreates the canonical view.
}
