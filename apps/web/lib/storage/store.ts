import "server-only";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { getSystemDb, systemLookup, type Database, type DatabaseTransaction } from "../db/client";
import { deploymentStorage, storageConnections } from "../db/schema";
import { withSnapshotMutationUsing } from "../db/snapshot-transaction";
import {
  ApplicationError,
  conflict,
  validationError,
} from "../errors/application-error";
import { decryptPassword, encryptPassword } from "./secrets";
import { inspectStorage } from "./provision";
import { connectionUrl, parseConnection } from "./validation";
import {
  DEPLOYMENT_STORAGE,
  type ConnectionView,
  type StorageConnection,
  type StorageScope,
} from "./types";

type Db = Database | DatabaseTransaction;
async function readRow(database: Db) {
  const [result] = await database
    .select({ connection: storageConnections })
    .from(deploymentStorage)
    .innerJoin(
      storageConnections,
      eq(deploymentStorage.connectionId, storageConnections.id),
    )
    .where(eq(deploymentStorage.singleton, true));
  return result?.connection ?? null;
}
function view(row: typeof storageConnections.$inferSelect): ConnectionView {
  const { encryptedPassword: _secret, ...safe } = row;
  void _secret;
  return safe;
}
export async function readStorageView(
  database: Db = getSystemDb(),
): Promise<ConnectionView | null> {
  const row = await readRow(database);
  return row ? view(row) : null;
}
export async function readStorageConnection(
  database: Db,
): Promise<StorageConnection | null> {
  const row = await readRow(database);
  return row
    ? {
        connectionId: row.id,
        revision: row.revision,
        schemaVersion: row.schemaVersion,
        url: connectionUrl(row),
        database: row.database,
        username: row.username,
        password: decryptPassword(row.id, row.encryptedPassword),
      }
    : null;
}
export async function resolveStorageConnection(
  scope: StorageScope = DEPLOYMENT_STORAGE,
): Promise<StorageConnection> {
  if (scope.kind !== "deployment") throw new Error("Unsupported storage scope");
  const connection = await systemLookup(readStorageConnection);
  if (!connection)
    throw new ApplicationError(
      "storage_not_configured",
      "ClickHouse storage is not configured",
    );
  return connection;
}
export async function saveStorageConnection(
  input: Record<string, unknown>,
  database: Database = getSystemDb(),
  provision = inspectStorage,
) {
  return withSnapshotMutationUsing(database, async (tx) => {
    // Held through bounded initialization; unrelated metadata reads remain available.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(718215901)`);
    const current = await readRow(tx);
    if (current && input.revision !== current.revision)
      throw conflict("ClickHouse connection was changed by another request");
    if (!current && input.revision !== undefined)
      throw conflict("ClickHouse connection is not configured");
    const candidate = parseConnection({
      ...input,
      password:
        input.password === undefined && current
          ? decryptPassword(current.id, current.encryptedPassword)
          : input.password,
    });
    if (
      current &&
      (current.host !== candidate.host ||
        current.port !== candidate.port ||
        current.secure !== candidate.secure ||
        current.database !== candidate.database)
    ) {
      throw validationError({
        host: [
          "The storage destination cannot be changed after initialization; moving data requires a separate migration",
        ],
      });
    }
    const id = current?.id ?? randomUUID();
    const encryptedPassword = encryptPassword(id, candidate.password);
    const checked = await provision(candidate, !current);
    if (checked.missingObjects.length)
      throw conflict(
        "ClickHouse schema is incomplete; restore the missing objects before updating credentials",
      );
    const { password: _password, ...fields } = candidate;
    void _password;
    const values = {
      ...fields,
      id,
      encryptedPassword,
      revision: (current?.revision ?? 0) + 1,
      schemaVersion: checked.schemaVersion,
    };
    const [saved] = current
      ? await tx
          .update(storageConnections)
          .set(values)
          .where(eq(storageConnections.id, id))
          .returning()
      : await tx.insert(storageConnections).values(values).returning();
    if (!current)
      await tx
        .insert(deploymentStorage)
        .values({ singleton: true, connectionId: id });
    return view(saved!);
  });
}

export async function testStorageConnection(
  input: Record<string, unknown>,
  database: Database = getSystemDb(),
) {
  if (input.password !== undefined)
    return inspectStorage(parseConnection(input));
  const current = await readRow(database);
  if (!current || input.revision !== current.revision)
    throw conflict("Reload the saved ClickHouse connection before testing");
  // A retained password must never be forwarded to a different submitted host.
  if (
    input.host !== current.host ||
    input.port !== current.port ||
    input.secure !== current.secure ||
    input.database !== current.database
  )
    throw conflict(
      "The saved password can only be tested against its saved destination",
    );
  return inspectStorage(
    parseConnection({
      ...input,
      password: decryptPassword(current.id, current.encryptedPassword),
    }),
  );
}
