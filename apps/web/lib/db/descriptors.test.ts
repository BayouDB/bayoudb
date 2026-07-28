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
import { descriptors } from "./schema";

const descriptorId = "11111111-1111-1111-1111-111111111111";
const definitionId = "22222222-2222-2222-2222-222222222222";
const selector = {
  path: "eventName",
  expected: { type: "string" as const, value: "checkout" },
};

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
    select: () => ({
      from: () => ({
        where: async () => [{ enabled: false }],
      }),
    }),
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
        createDescriptorUsing(database, { name: " checkout ", selectors: [selector] }),
      (database: Database) =>
        editDescriptorUsing(database, descriptorId, {
          name: "checkout edited",
          selectors: [selector],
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
      }),
    ).rejects.toThrow("descriptor not found");
    expect(trace).toEqual(["begin", "descriptor-update"]);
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
        }),
      ).rejects.toThrow("does not match its scalar tag");
      expect(trace).toEqual([]);
    }
  });

  test("rejects an empty selector list before opening a transaction", async () => {
    const trace: string[] = [];
    await expect(
      createDescriptorUsing(fakeDatabase(trace), { name: "empty", selectors: [] }),
    ).rejects.toThrow("at least one selector");
    expect(trace).toEqual([]);
  });
});
