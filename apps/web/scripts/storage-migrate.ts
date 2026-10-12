import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../lib/db/schema";
import { migrateStorage } from "../lib/storage/migrate";
import { STORAGE_SCHEMA_VERSION } from "../lib/storage/provision";
import { ApplicationError } from "../lib/errors/application-error";

async function main() {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    const result = await migrateStorage(drizzle(client, { schema }));
    console.log(
      result.upgraded
        ? `ClickHouse storage upgraded to schema version ${STORAGE_SCHEMA_VERSION}`
        : "ClickHouse storage schema is current and verified",
    );
  } catch (error) {
    console.error(
      error instanceof ApplicationError
        ? error.message
        : "Storage upgrade failed; keep ingestion stopped and check database access",
    );
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
void main();
