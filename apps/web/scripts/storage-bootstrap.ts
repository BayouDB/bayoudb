import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../lib/db/schema";
import { readStorageView, saveStorageConnection } from "../lib/storage/store";
import { ApplicationError } from "../lib/errors/application-error";

async function main() {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    const db = drizzle(client, { schema });
    if (await readStorageView(db)) {
      console.log("ClickHouse storage is already configured; seed skipped");
    } else {
      const url = new URL(
        process.env.CLICKHOUSE_URL ||
          `http://${process.env.CLICKHOUSE_HOST || "127.0.0.1"}:${process.env.CLICKHOUSE_HTTP_PORT || "8123"}`,
      );
      if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== "/" ||
        !["http:", "https:"].includes(url.protocol)
      )
        throw new Error("Invalid bootstrap ClickHouse URL");
      await saveStorageConnection(
        {
          name: "ClickHouse",
          host: url.hostname.replace(/^\[|\]$/g, ""),
          port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
          secure: url.protocol === "https:",
          database: process.env.CLICKHOUSE_DB || "bayoudb",
          username: process.env.CLICKHOUSE_USER ?? "bayoudb",
          password: process.env.CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password",
        },
        db,
      );
      console.log("ClickHouse storage initialized");
    }
  } catch (error) {
    // Connection strings/driver errors can contain credentials; never print them.
    console.error(
      error instanceof ApplicationError
        ? error.message
        : "ClickHouse bootstrap failed; check configuration and database access",
    );
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
void main();
