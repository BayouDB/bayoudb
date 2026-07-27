import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema";

type SqlClient = ReturnType<typeof postgres>;

const globalForPostgres = globalThis as typeof globalThis & {
  bayouPostgres?: SqlClient;
};

export function getDb() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }

  const sql =
    globalForPostgres.bayouPostgres ??
    postgres(databaseUrl, { max: process.env.NODE_ENV === "development" ? 10 : 20 });

  if (process.env.NODE_ENV === "development") {
    globalForPostgres.bayouPostgres = sql;
  }

  return drizzle(sql, { schema });
}

export type Database = ReturnType<typeof getDb>;
export type DatabaseTransaction = Parameters<
  Parameters<Database["transaction"]>[0]
>[0];
