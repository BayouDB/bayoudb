import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { sql as querySql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { Admission } from "../grpc/admission";
import * as schema from "./schema";

type SqlClient = ReturnType<typeof postgres>;

// Drizzle invokes this hook before every driver dispatch, including the
// next statement of an already-running multi-step metadata lookup.
const rpcGuard = { logQuery() { queryContext.getStore()?.signal.throwIfAborted(); } };

const globalForPostgres = globalThis as typeof globalThis & {
  bayouPostgres?: SqlClient;
};

/** Dedicated gRPC tenant transactions must not hold the pool used for storage lookups. */
export function createQueryPool(max: number) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("Invalid query pool size");
  return drizzle(postgres(url, { max }), { schema, logger: rpcGuard });
}

export const SYSTEM_POOL_SIZE = process.env.NODE_ENV === "development" ? 10 : 20;

/** Privileged connection: authentication, provisioning and snapshot assembly only. */
export function getSystemDb() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }

  const sql =
    globalForPostgres.bayouPostgres ??
    postgres(databaseUrl, { max: SYSTEM_POOL_SIZE });

  globalForPostgres.bayouPostgres = sql;

  return drizzle(sql, { schema, logger: rpcGuard });
}

export type Database = ReturnType<typeof getSystemDb>;
export type DatabaseTransaction = Parameters<
  Parameters<Database["transaction"]>[0]
>[0];

const scope = new AsyncLocalStorage<{ tenantId: string; database: DatabaseTransaction }>();

export function currentTenantId(): string {
  const value = scope.getStore();
  if (!value) throw new Error("Tenant scope is required");
  return value.tenantId;
}

/** Catalog code can only obtain a connection inside an authenticated tenant scope. */
export function getDb(): Database {
  const value = scope.getStore();
  if (!value) throw new Error("Tenant scope is required");
  // Drizzle transactions implement the query/transaction API, but omit $client.
  return value.database as unknown as Database;
}

export const queryContext = new AsyncLocalStorage<{ signal: AbortSignal; deadline: number; canceller: Database; systemAdmission: Admission }>();

async function queryTransaction<T>(database: Database, run: (tx: DatabaseTransaction) => Promise<T>) {
  const rpc = queryContext.getStore();
  if (!rpc) return database.transaction(run);
  rpc.signal.throwIfAborted();
  return database.transaction(async (tx) => {
    rpc.signal.throwIfAborted();
    const marker = "bayou-query-" + crypto.randomUUID();
    const ms = Math.max(1, Math.min(10000, Math.ceil(rpc.deadline - Date.now())));
    await tx.execute(querySql`SELECT set_config('statement_timeout', ${String(ms)}, true), set_config('application_name', ${marker}, true)`);
    rpc.signal.throwIfAborted();
    // The marker is transaction-local. Wait for the cancellation request
    // before returning this backend to the pool, including on rollback.
    let cancelling: Promise<unknown> | undefined;
    const cancel = () => {
      cancelling = rpc.canceller.execute(querySql`
        SELECT pg_cancel_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${marker} AND state = 'active'
      `).catch(() => undefined);
    };
    rpc.signal.addEventListener("abort", cancel, { once: true });
    try {
      return await run(tx);
    } finally {
      rpc.signal.removeEventListener("abort", cancel);
      await cancelling;
    }
  });
}

export function systemLookup<T>(run: (db: Database | DatabaseTransaction) => Promise<T>) {
  const db = getSystemDb();
  const rpc = queryContext.getStore();
  return rpc ? rpc.systemAdmission.run(rpc.signal, () => queryTransaction(db, run)) : run(db);
}

export async function withTenantUsing<T>(
  database: Database,
  tenantId: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!tenantId || tenantId.length > 128) throw new Error("Invalid tenant scope");
  const existing = scope.getStore();
  if (existing) {
    if (existing.tenantId !== tenantId) throw new Error("Cannot change tenant inside a transaction");
    return run();
  }
  return queryTransaction(database, async (tx) => {
    await tx.execute(querySql`SELECT set_config('bayou.tenant_id', ${tenantId}, true)`);
    // Owners and superusers bypass RLS. Always execute catalog work as this
    // restricted, non-owner role, even in the local development database.
    await tx.execute(querySql`SET LOCAL ROLE bayou_tenant`);
    return scope.run({ tenantId, database: tx }, run);
  });
}

export function withTenant<T>(tenantId: string, run: () => Promise<T>): Promise<T> {
  return withTenantUsing(getSystemDb(), tenantId, run);
}
