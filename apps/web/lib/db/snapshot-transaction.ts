import { eq, sql } from "drizzle-orm";

import { getDb, type Database, type DatabaseTransaction } from "./client";
import { snapshotState } from "./schema";

export type SnapshotMutationResult<T> = {
  value: T;
  /** Postgres bigint rendered losslessly for JSON and ETags. */
  snapshotVersion: string;
};

/**
 * Run a snapshot-bearing mutation and bump the singleton version atomically.
 * Snapshot tables must not be changed outside this helper.
 */
export async function withSnapshotMutation<T>(
  mutate: (tx: DatabaseTransaction) => Promise<T>,
): Promise<SnapshotMutationResult<T>> {
  return withSnapshotMutationUsing(getDb(), mutate);
}

/** Injectable seam for tests; application code should use withSnapshotMutation. */
export async function withSnapshotMutationUsing<T>(
  database: Database,
  mutate: (tx: DatabaseTransaction) => Promise<T>,
): Promise<SnapshotMutationResult<T>> {
  return database.transaction(async (tx) => {
    const value = await mutate(tx);
    const [state] = await tx
      .update(snapshotState)
      .set({ snapshotVersion: sql`${snapshotState.snapshotVersion} + 1` })
      .where(eq(snapshotState.singleton, true))
      .returning({ snapshotVersion: snapshotState.snapshotVersion });

    if (!state) {
      throw new Error("snapshot_state singleton is missing");
    }

    return { value, snapshotVersion: state.snapshotVersion.toString() };
  });
}
