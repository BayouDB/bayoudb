import { describe, expect, test } from "bun:test";

import type { Database, DatabaseTransaction } from "./client";
import { withSnapshotMutationUsing } from "./snapshot-transaction";

function fakeDatabase(trace: string[], version = BigInt(1)): Database {
  const tx = {
    update: () => {
      trace.push("version-update");
      return {
        set: () => ({
          where: () => ({
            returning: async () => [{ snapshotVersion: version }],
          }),
        }),
      };
    },
  } as unknown as DatabaseTransaction;

  return {
    transaction: async (callback: (value: DatabaseTransaction) => Promise<unknown>) => {
      trace.push("transaction-begin");
      const result = await callback(tx);
      trace.push("transaction-commit");
      return result;
    },
  } as unknown as Database;
}

describe("withSnapshotMutation", () => {
  test("mutates first and bumps exactly once in the same transaction", async () => {
    const trace: string[] = [];
    const result = await withSnapshotMutationUsing(fakeDatabase(trace, BigInt(9)), async () => {
      trace.push("mutation");
      return "saved";
    });

    expect(result).toEqual({ value: "saved", snapshotVersion: "9" });
    expect(trace).toEqual([
      "transaction-begin",
      "mutation",
      "version-update",
      "transaction-commit",
    ]);
  });

  test("does not attempt a version bump when the mutation fails", async () => {
    const trace: string[] = [];
    await expect(
      withSnapshotMutationUsing(fakeDatabase(trace), async () => {
        trace.push("mutation");
        throw new Error("write failed");
      }),
    ).rejects.toThrow("write failed");

    expect(trace).toEqual(["transaction-begin", "mutation"]);
  });

  test("fails the transaction when the singleton row is absent", async () => {
    const trace: string[] = [];
    const database = fakeDatabase(trace);
    const txDatabase = database as unknown as {
      transaction: (callback: (tx: DatabaseTransaction) => Promise<unknown>) => Promise<unknown>;
    };
    txDatabase.transaction = async (callback) => {
      const tx = {
        update: () => ({
          set: () => ({ where: () => ({ returning: async () => [] }) }),
        }),
      } as unknown as DatabaseTransaction;
      return callback(tx);
    };

    await expect(
      withSnapshotMutationUsing(database, async () => "saved"),
    ).rejects.toThrow("snapshot_state singleton is missing");
  });
});
