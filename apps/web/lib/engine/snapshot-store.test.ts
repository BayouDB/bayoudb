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

  test("serializes deterministic schema v2 components from the same transaction", async () => {
    const descriptor = {
      descriptorId: "00000000-0000-0000-0000-000000000001",
      selectors: [
        { path: "eventName", expected: { type: "string" as const, value: "checkout" } },
        {
          path: "orderId",
          expected: { type: "number" as const, value: "9007199254740993" },
        },
        { path: "appName" },
      ],
      samplingEnabled: true,
      samplingTtlHours: 168,
    };
    const definitionRow = {
      definitionId: "11111111-1111-1111-1111-111111111111",
      metricId: "22222222-2222-2222-2222-222222222222",
      version: 1,
      valueExpression: "payload.value",
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      labels: [{ name: "region", path: "payload.region" }],
      timestampSource: "field" as const,
      timestampPath: "payload.timestamp",
      timestampEncoding: "epoch_millis" as const,
      timestampFailurePolicy: "reject_output" as const,
    };
    const association = {
      definitionId: definitionRow.definitionId,
      descriptorId: descriptor.descriptorId,
    };
    const unmatchedSampling = {
      enabled: false,
      ttlHours: 24,
      sampleScopeId: "44444444-4444-4444-4444-444444444444",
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
        if (selects === 2) return query([descriptor]);
        if (selects === 3) return query([definitionRow]);
        if (selects === 4) return query([association]);
        if (selects === 5) return query([unmatchedSampling]);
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
        schemaVersion: 2,
        snapshotVersion: "13",
        descriptors: [{
          descriptorId: descriptor.descriptorId,
          selectors: descriptor.selectors,
          sampling: { enabled: true, ttlHours: 168 },
        }],
        definitions: [
          {
            definitionId: definitionRow.definitionId,
            metricId: definitionRow.metricId,
            version: 1,
            valueExpression: "payload.value",
            filterExpression: null,
            valueType: "numeric",
            granularitySeconds: 30,
            descriptorIds: [descriptor.descriptorId],
            labels: [{ name: "region", path: "payload.region" }],
            timestampSource: {
              kind: "field",
              path: "payload.timestamp",
              encoding: "epochMillis",
              onFailure: "rejectOutput",
            },
          },
        ],
        ingestionApiKeys: [apiKey],
        unmatchedSampling,
      },
    });
    expect(selects).toBe(6);

    // The engine distinguishes a key selector from a match on JSON null by the
    // absence of the property, so assert the serialized bytes rather than a
    // structural comparison that treats `expected: undefined` as equal.
    const serialized = JSON.parse(JSON.stringify(result));
    expect(serialized.snapshot.descriptors[0].selectors[2]).toEqual({ path: "appName" });
    expect(JSON.stringify(serialized.snapshot.descriptors[0].selectors[2])).toBe('{"path":"appName"}');
  });
});
