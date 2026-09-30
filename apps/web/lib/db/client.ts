import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { sql as querySql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema";

type SqlClient = ReturnType<typeof postgres>;

const globalForPostgres = globalThis as typeof globalThis & {
  bayouPostgres?: SqlClient;
};

/** Privileged connection: authentication, provisioning and snapshot assembly only. */
export function getSystemDb() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }

  const sql =
    globalForPostgres.bayouPostgres ??
    postgres(databaseUrl, { max: process.env.NODE_ENV === "development" ? 10 : 20 });

  globalForPostgres.bayouPostgres = sql;

  return drizzle(sql, { schema });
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
  return database.transaction(async (tx) => {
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
