import { and, asc, eq, isNull } from "drizzle-orm";

import { getDb, type Database, type DatabaseTransaction } from "../db/client";
import {
  ingestionApiKeys,
  metricDefinitions,
  metricDefinitionVersions,
  snapshotState,
} from "../db/schema";
import {
  SNAPSHOT_SCHEMA_VERSION,
  type DefinitionSnapshot,
  type SnapshotReadResult,
  type SnapshotVersion,
} from "./snapshot";

export interface SnapshotStore {
  read(expectedVersion?: SnapshotVersion): Promise<SnapshotReadResult>;
}

export class PostgresSnapshotStore implements SnapshotStore {
  constructor(private readonly database: Database = getDb()) {}

  async read(expectedVersion?: SnapshotVersion): Promise<SnapshotReadResult> {
    return readSnapshotUsing(this.database, expectedVersion);
  }
}

/** Injectable seam used to verify the transaction contract. */
export async function readSnapshotUsing(
  database: Database,
  expectedVersion?: SnapshotVersion,
): Promise<SnapshotReadResult> {
  return database.transaction(
    async (tx) => readInTransaction(tx, expectedVersion),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function readInTransaction(
  tx: DatabaseTransaction,
  expectedVersion?: SnapshotVersion,
): Promise<SnapshotReadResult> {
  const [state] = await tx
    .select({ snapshotVersion: snapshotState.snapshotVersion })
    .from(snapshotState)
    .where(eq(snapshotState.singleton, true));

  if (!state) throw new Error("snapshot_state singleton is missing");
  const version = state.snapshotVersion.toString();

  // This branch intentionally precedes every component query. A 304 is a
  // singleton-row read, not a full snapshot read whose result is discarded.
  if (expectedVersion === version) return { kind: "not-modified", version };

  const rows = await tx
    .select({
      definitionId: metricDefinitions.id,
      metricId: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueExpression: metricDefinitionVersions.valueExpression,
      filterExpression: metricDefinitionVersions.filterExpression,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
    })
    .from(metricDefinitions)
    .innerJoin(
      metricDefinitionVersions,
      eq(metricDefinitionVersions.definitionId, metricDefinitions.id),
    )
    .where(
      and(
        eq(metricDefinitions.enabled, true),
        isNull(metricDefinitions.deletedAt),
        eq(metricDefinitionVersions.isCurrent, true),
      ),
    )
    .orderBy(asc(metricDefinitions.id));

  const definitions: DefinitionSnapshot[] = rows;
  const keyRows = await tx
    .select({ id: ingestionApiKeys.id, sha256: ingestionApiKeys.sha256 })
    .from(ingestionApiKeys)
    .where(isNull(ingestionApiKeys.revokedAt))
    .orderBy(asc(ingestionApiKeys.id));

  return {
    kind: "snapshot",
    snapshot: {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      snapshotVersion: version,
      definitions,
      ingestionApiKeys: keyRows,
    },
  };
}
