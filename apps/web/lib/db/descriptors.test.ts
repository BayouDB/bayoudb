import { describe, expect, test } from "bun:test";

import type { Database, DatabaseTransaction } from "./client";
import type { DescriptorSelector } from "./metadata-types";
import {
  assignDefinitionDescriptorUsing,
  createDescriptorUsing,
  editDescriptorUsing,
  setDescriptorEnabledUsing,
  unassignDefinitionDescriptorUsing,
} from "./descriptors";
import { descriptors, metricDefinitions } from "./schema";

const descriptorId = "11111111-1111-1111-1111-111111111111";
const definitionId = "22222222-2222-2222-2222-222222222222";
const selector = {
  path: "eventName",
  expected: { type: "string" as const, value: "checkout" },
};
const wallClock = { kind: "wallClock" as const };

function fakeDatabase(trace: string[], descriptorExists = true): Database {
  const returningRows = (table: unknown) => {
    if (table === descriptors) {
      return descriptorExists ? [{ descriptorId }] : [];
    }
    return [{ definitionId, descriptorId }];
  };
  const mutationBuilder = (table: unknown, action: string) => ({
    values: () => ({
      returning: async () => {
        trace.push(action);
        return returningRows(table);
      },
    }),
    set: () => ({
      where: () => ({
        returning: async () => {
          trace.push(action);
          return returningRows(table);
        },
      }),
    }),
    where: () => ({
      returning: async () => {
        trace.push(action);
        return returningRows(table);
      },
    }),
  });
  const tx = {
    insert: (table: unknown) =>
      mutationBuilder(
        table,
        table === descriptors ? "descriptor-create" : "association-create",
      ),
    update: (table: unknown) => {
      if (table === descriptors) return mutationBuilder(table, "descriptor-update");
      return {
        set: () => ({
          where: () => ({
            returning: async () => {
              trace.push("version-bump");
              return [{ snapshotVersion: BigInt(9) }];
            },
          }),
        }),
      };
    },
    delete: (table: unknown) => mutationBuilder(table, "association-delete"),
    execute: async () => { trace.push("scheduling-lock"); },
    // One chainable, awaitable builder: the descriptor edit now reads its own
    // row, checks sibling descriptors for inherited ambiguity, and looks for
    // inheriting versions to cascade, so the fake answers by source table
    // rather than by a fixed call shape.
    select: () => {
      let table: unknown;
      const chain: Record<string, unknown> = {};
      const rows = () => {
        if (table === descriptors) {
          return descriptorExists
            ? [{
              id: descriptorId,
              revision: 1,
              timestampSource: "wall_clock",
              timestampPath: null,
              timestampEncoding: null,
              timestampFailurePolicy: null,
            }]
            : [];
        }
        if (table === metricDefinitions) return [{ enabled: false }];
        return [];
      };
      for (const method of ["from", "innerJoin", "leftJoin", "where", "for", "limit", "orderBy"]) {
        chain[method] = (first: unknown) => {
          if (method === "from") table = first;
          return chain;
        };
      }
      chain.then = (resolve: (value: unknown) => unknown) => resolve(rows());
      return chain;
    },
  } as unknown as DatabaseTransaction;
  return {
    transaction: async (callback: (tx: DatabaseTransaction) => Promise<unknown>) => {
      trace.push("begin");
      const result = await callback(tx);
      trace.push("commit");
      return result;
    },
  } as unknown as Database;
}

describe("descriptor snapshot mutations", () => {
  test("create, edit, enable, assign, and unassign each bump exactly once", async () => {
    const operations = [
      (database: Database) =>
        createDescriptorUsing(database, { name: " checkout ", selectors: [selector], timestampSource: wallClock }),
      (database: Database) =>
        editDescriptorUsing(database, descriptorId, {
          name: "checkout edited",
          selectors: [selector],
          timestampSource: wallClock,
        }),
      (database: Database) => setDescriptorEnabledUsing(database, descriptorId, true),
      (database: Database) =>
        assignDefinitionDescriptorUsing(database, definitionId, descriptorId),
      (database: Database) =>
        unassignDefinitionDescriptorUsing(database, definitionId, descriptorId),
    ];

    for (const operation of operations) {
      const trace: string[] = [];
      const result = await operation(fakeDatabase(trace));
      expect(result.snapshotVersion).toBe("9");
      expect(trace[0]).toBe("begin");
      expect(trace.at(-1)).toBe("commit");
      expect(trace.filter((item) => item === "version-bump")).toHaveLength(1);
      expect(trace.indexOf("version-bump")).toBe(trace.length - 2);
    }
  });

  test("a failed descriptor mutation does not attempt a version bump", async () => {
    const trace: string[] = [];
    await expect(
      editDescriptorUsing(fakeDatabase(trace, false), descriptorId, {
        name: "missing",
        selectors: [selector],
        timestampSource: wallClock,
      }),
    ).rejects.toThrow("descriptor not found");
    // The edit now locks scheduling and reads its own row first, so a missing
    // descriptor is refused before any write is attempted.
    expect(trace).toEqual(["begin", "scheduling-lock"]);
  });

  test("accepts every canonical decimal boundary without losing digits", async () => {
    const values = [
      "79228162514264337593543950335",
      "-79228162514264337593543950335",
      "0.0000000000000000000000000001",
      "9007199254740993",
    ];

    for (const value of values) {
      const trace: string[] = [];
      const result = await createDescriptorUsing(fakeDatabase(trace), {
        name: "numeric",
        selectors: [{ path: "amount", expected: { type: "number", value } }],
        timestampSource: wallClock,
      });
      expect(result.snapshotVersion).toBe("9");
      expect(trace.filter((item) => item === "version-bump")).toHaveLength(1);
    }
  });

  test("rejects malformed or lossy numeric selectors without a version bump", async () => {
    const invalidExpectedValues: unknown[] = [
      "79228162514264337593543950336",
      "0.00000000000000000000000000001",
      "1e3",
      "1.0",
      "-0",
      Number("9007199254740993"),
      Number.POSITIVE_INFINITY,
    ];

    for (const value of invalidExpectedValues) {
      const trace: string[] = [];
      const lossySelector = {
        path: "amount",
        expected: { type: "number", value },
      } as unknown as DescriptorSelector;
      await expect(
        createDescriptorUsing(fakeDatabase(trace), {
          name: "bad scalar",
          selectors: [lossySelector],
          timestampSource: wallClock,
        }),
      ).rejects.toThrow("does not match its scalar tag");
      expect(trace).toEqual([]);
    }
  });

  test("rejects an empty selector list before opening a transaction", async () => {
    const trace: string[] = [];
    await expect(
      createDescriptorUsing(fakeDatabase(trace), { name: "empty", selectors: [], timestampSource: wallClock }),
    ).rejects.toThrow("at least one selector");
    expect(trace).toEqual([]);
  });
});
