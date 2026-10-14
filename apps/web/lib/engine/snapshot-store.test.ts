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
        if (selects === 2) return query([{ id: "default" }]);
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

  test("serializes deterministic schema v6 components from the same transaction", async () => {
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
      // The descriptor's default is read to resolve inheriting definitions; this
      // one's metric carries an explicit override, so the default is irrelevant
      // to the serialized result and stays arrival time.
      timestampSource: "wall_clock" as const,
      timestampPath: null,
      timestampEncoding: null,
      timestampFailurePolicy: null,
    };
    const definitionRow = {
      definitionId: "11111111-1111-1111-1111-111111111111",
      metricId: "22222222-2222-2222-2222-222222222222",
      version: 1,
      valueExpression: "payload.value",
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      rowSourceKind: "array" as const,
      rowSourceExpression: "payload.data",
      labels: [
        { name: "appName", path: "appName", source: "event" as const },
        { name: "region", path: "region", source: "item" as const },
      ],
      timestampSource: "field" as const,
      timestampPath: "payload.timestamp",
      timestampEncoding: "epoch_millis" as const,
      timestampFailurePolicy: "reject_output" as const,
    };
    const association = {
      definitionId: definitionRow.definitionId,
      descriptorId: descriptor.descriptorId,
      keyBinding: null,
    };
    const unmatchedSamplingRow = {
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
        if (selects === 2) return query([{ id: "default" }]);
        if (selects === 1) return query([{ snapshotVersion: BigInt(13) }]);
        if (selects === 3) return query([descriptor]);
        if (selects === 4) return query([definitionRow]);
        if (selects === 5) return query([association]);
        if (selects === 6) return query([unmatchedSamplingRow]);
        return query(selects === 7 ? [apiKey] : []);
      },
    } as unknown as DatabaseTransaction;
    const database = {
      transaction: async (callback: (value: DatabaseTransaction) => Promise<unknown>) =>
        callback(tx),
    } as unknown as Database;

    const result = await readSnapshotUsing(database, "12");

    expect(result).toEqual({
      kind: "snapshot",
      snapshot: { tenants: [{ tenantId: "default", descriptors: [{
          descriptorId: descriptor.descriptorId,
          selectors: descriptor.selectors,
          sampling: { enabled: true, ttlHours: 168 },
        }], definitions: [
          {
            definitionId: definitionRow.definitionId,
            metricId: definitionRow.metricId,
            version: 1,
            valueExpression: "payload.value",
            filterExpression: null,
            valueType: "numeric",
            granularitySeconds: 30,
            rowSource: { kind: "array", expression: "payload.data" },
            descriptors: [{ descriptorId: descriptor.descriptorId }],
            labels: [
              { name: "appName", path: "appName", source: "event" },
              { name: "region", path: "region", source: "item" },
            ],
            timestampSource: {
              kind: "field",
              path: "payload.timestamp",
              encoding: "epochMillis",
              onFailure: "rejectOutput",
            },
          },
        ], ingestionApiKeys: [apiKey], unmatchedSampling: {
          enabled: true,
          ttlHours: 24,
          sampleScopeId: unmatchedSamplingRow.sampleScopeId,
        } }],
        storage: null, schemaVersion: 6,
        snapshotVersion: "13",




      },
    });
    expect(selects).toBe(8);

    // The engine distinguishes a key selector from a match on JSON null by the
    // absence of the property, so assert the serialized bytes rather than a
    // structural comparison that treats `expected: undefined` as equal.
    const serialized = JSON.parse(JSON.stringify(result));
    expect(serialized.snapshot.tenants[0]!.descriptors[0].selectors[2]).toEqual({ path: "appName" });
    expect(JSON.stringify(serialized.snapshot.tenants[0]!.descriptors[0].selectors[2])).toBe('{"path":"appName"}');
    // An unbound association is the absent property, never `"keyBinding":null`.
    expect(JSON.stringify(serialized.snapshot.tenants[0]!.definitions[0].descriptors)).toBe(
      `[{"descriptorId":"${descriptor.descriptorId}"}]`,
    );
  });

  test("rejects a corrupt persisted row source instead of falling back to event scope", async () => {
    const definitionId = "11111111-1111-1111-1111-111111111111";
    let selects = 0;
    const tx = {
      select: () => {
        selects += 1;
        if (selects === 2) return query([{ id: "default" }]);
        if (selects === 1) return query([{ snapshotVersion: BigInt(13) }]);
        if (selects === 3) return query([]);
        return query([{
          definitionId,
          metricId: "22222222-2222-2222-2222-222222222222",
          version: 1,
          valueExpression: "payload.value",
          filterExpression: null,
          valueType: "numeric" as const,
          granularitySeconds: 30,
          rowSourceKind: "array" as const,
          rowSourceExpression: "   ",
          labels: [],
          timestampSource: "wall_clock" as const,
          timestampPath: null,
          timestampEncoding: null,
          timestampFailurePolicy: null,
        }]);
      },
    } as unknown as DatabaseTransaction;
    const database = {
      transaction: async (callback: (value: DatabaseTransaction) => Promise<unknown>) =>
        callback(tx),
    } as unknown as Database;

    await expect(readSnapshotUsing(database, "12")).rejects.toThrow(
      `array row source must have a non-empty expression (definition ${definitionId} version 1)`,
    );
    expect(selects).toBe(5);
  });

  test("serializes a bound association as an ordered keyBinding on the wire", async () => {
    const boundDescriptorId = "00000000-0000-0000-0000-0000000000aa";
    const unboundDescriptorId = "00000000-0000-0000-0000-0000000000bb";
    const definitionRow = {
      definitionId: "11111111-1111-1111-1111-111111111111",
      metricId: "22222222-2222-2222-2222-222222222222",
      version: 3,
      valueExpression: "payload.amount",
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      rowSourceKind: "event" as const,
      rowSourceExpression: null,
      labels: [],
      timestampSource: "wall_clock" as const,
      timestampPath: null,
      timestampEncoding: null,
      timestampFailurePolicy: null,
    };
    const keyBinding = [
      {
        path: "eventName",
        values: [
          { type: "string" as const, value: "login" },
          { type: "string" as const, value: "logout" },
        ],
      },
      // A number rides through as canonical decimal text. Round-tripping it as a
      // JavaScript number would round it and the binding would then never match
      // the event whose value produced it.
      { path: "payload.orderId", values: [{ type: "number" as const, value: "9007199254740993" }] },
    ];
    // The store orders associations by `(definitionId, descriptorId)`, and the
    // rows arrive in that order; the snapshot must preserve it so identical
    // content keeps producing identical bytes and therefore a stable ETag.
    const associationRows = [
      { definitionId: definitionRow.definitionId, descriptorId: boundDescriptorId, keyBinding },
      { definitionId: definitionRow.definitionId, descriptorId: unboundDescriptorId, keyBinding: null },
    ];
    let selects = 0;
    const tx = {
      select: () => {
        selects += 1;
        if (selects === 2) return query([{ id: "default" }]);
        if (selects === 1) return query([{ snapshotVersion: BigInt(21) }]);
        if (selects === 3) return query([]);
        if (selects === 4) return query([definitionRow]);
        if (selects === 5) return query(associationRows);
        if (selects === 6) {
          return query([{ enabled: false, ttlHours: 24, sampleScopeId: "44444444-4444-4444-4444-444444444444" }]);
        }
        return query([]);
      },
    } as unknown as DatabaseTransaction;
    const database = {
      transaction: async (callback: (value: DatabaseTransaction) => Promise<unknown>) => callback(tx),
    } as unknown as Database;

    const result = await readSnapshotUsing(database, "20");

    expect(result.kind === "snapshot" ? result.snapshot.tenants[0] : null).toMatchObject({
        definitions: [{
          descriptors: [
            { descriptorId: boundDescriptorId, keyBinding },
            { descriptorId: unboundDescriptorId },
          ],
        }],
    });

    if (result.kind !== "snapshot") throw new Error("expected a full snapshot read");
    expect(JSON.stringify(result.snapshot.tenants[0]!.definitions[0]?.descriptors)).toBe(
      `[{"descriptorId":"${boundDescriptorId}","keyBinding":[`
      + '{"path":"eventName","values":[{"type":"string","value":"login"},{"type":"string","value":"logout"}]},'
      + '{"path":"payload.orderId","values":[{"type":"number","value":"9007199254740993"}]}]},'
      + `{"descriptorId":"${unboundDescriptorId}"}]`,
    );
  });
});
