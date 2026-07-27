import { describe, expect, test } from "bun:test";

import type { Database, DatabaseTransaction } from "../db/client";
import { readSnapshotUsing } from "./snapshot-store";

function query(rows: unknown[]) {
  const builder = {
    from: () => builder,
    where: () => builder,
    innerJoin: () => builder,
    orderBy: () => builder,
    then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
  };
  return builder;
}

describe("PostgresSnapshotStore", () => {
  test("uses one read-only repeatable-read transaction and skips rows for 304", async () => {
    let selects = 0;
    let options: unknown;
    const tx = {
      select: () => {
        selects += 1;
        return query([{ snapshotVersion: BigInt(12) }]);
      },
    } as unknown as DatabaseTransaction;
    const database = {
      transaction: async (
        callback: (value: DatabaseTransaction) => Promise<unknown>,
        suppliedOptions: unknown,
      ) => {
        options = suppliedOptions;
        return callback(tx);
      },
    } as unknown as Database;

    const result = await readSnapshotUsing(database, "12");

    expect(result).toEqual({ kind: "not-modified", version: "12" });
    expect(selects).toBe(1);
    expect(options).toEqual({
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
  });

  test("serializes active current definitions from the same transaction", async () => {
    const definition = {
      definitionId: "11111111-1111-1111-1111-111111111111",
      metricId: "22222222-2222-2222-2222-222222222222",
      version: 1,
      valueExpression: "payload.value",
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
    };
    const apiKey = {
      id: "33333333-3333-3333-3333-333333333333",
      sha256: "a".repeat(64),
    };
    let selects = 0;
    const tx = {
      select: () => {
        selects += 1;
        if (selects === 1) return query([{ snapshotVersion: BigInt(13) }]);
        if (selects === 2) return query([definition]);
        return query([apiKey]);
      },
    } as unknown as DatabaseTransaction;
    const database = {
      transaction: async (callback: (value: DatabaseTransaction) => Promise<unknown>) =>
        callback(tx),
    } as unknown as Database;

    const result = await readSnapshotUsing(database, "12");

    expect(result).toEqual({
      kind: "snapshot",
      snapshot: {
        schemaVersion: 1,
        snapshotVersion: "13",
        definitions: [definition],
        ingestionApiKeys: [apiKey],
      },
    });
    expect(selects).toBe(3);
  });
});
