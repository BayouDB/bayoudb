import { describe, expect, test } from "bun:test";

import { ApplicationError } from "../errors/application-error";
import type { Database, DatabaseTransaction } from "./client";
import type { DescriptorSelector } from "./metadata-types";
import {
  assignDefinitionDescriptorUsing,
  createDescriptorUsing,
  editDescriptorUsing,
  setDescriptorEnabledUsing,
  softDeleteDescriptorUsing,
  unassignDefinitionDescriptorUsing,
} from "./descriptors";
import { descriptors, metricDefinitionDescriptors, metricDefinitionVersions, metricDefinitions } from "./schema";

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
type CascadeRecorded = {
  version?: Record<string, unknown>;
};

function cascadeDatabase(recorded: CascadeRecorded): Database {
  const affected = {
    id: "version-1",
    definitionId: "definition",
    version: 1,
    valueExpression: "item.value",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 30,
    rowSourceKind: "array" as const,
    rowSourceExpression: "payload.data",
    labels: [
      { name: "appName", path: "appName", source: "event" as const },
      { name: "region", path: "region", source: "item" as const },
    ],
  };
  let associationSelects = 0;
  const select = () => {
    let source: unknown = null;
    let order = 0;
    const builder: Record<string, unknown> = {};
    builder.from = (table: unknown) => {
      source = table;
      if (table === metricDefinitionDescriptors) order = ++associationSelects;
      return builder;
    };
    for (const method of ["innerJoin", "where", "for", "limit", "orderBy"]) {
      builder[method] = () => builder;
    }
    builder.then = (resolve: (value: unknown[]) => unknown) => {
      const rows = source === descriptors
        ? [{
          id: descriptorId,
          revision: 1,
          timestampSource: "wall_clock" as const,
          timestampPath: null,
          timestampEncoding: null,
          timestampFailurePolicy: null,
        }]
        : source === metricDefinitionDescriptors && order >= 3
          ? [affected]
          : [];
      return Promise.resolve(rows).then(resolve);
    };
    return builder;
  };
  const tx = {
    execute: async () => undefined,
    select,
    update: (table: unknown) => {
      if (table === descriptors) {
        return {
          set: () => ({
            where: () => ({
              returning: async () => [{ descriptorId, revision: 2 }],
            }),
          }),
        };
      }
      return {
        set: () => ({
          where: () => ({
            returning: async () => [{ snapshotVersion: BigInt(9) }],
          }),
        }),
      };
    },
    insert: (table: unknown) => ({
      values: (value: unknown) => {
        if (table === metricDefinitionVersions) recorded.version = value as Record<string, unknown>;
        return {
          returning: async () => [],
          then: (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
        };
      },
    }),
  } as unknown as DatabaseTransaction;
  return {
    transaction: async (callback: (tx: DatabaseTransaction) => Promise<unknown>) => ({
      value: await callback(tx),
      snapshotVersion: "9",
    }),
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
  test("cascaded inherited versions preserve array extraction and reset timestamp inheritance", async () => {
    const recorded: CascadeRecorded = {};
    const result = await editDescriptorUsing(cascadeDatabase(recorded), descriptorId, {
      name: "checkout edited",
      selectors: [selector],
      timestampSource: {
        kind: "field",
        path: "payload.at",
        encoding: "epochMillis",
        onFailure: "wallClockFallback",
      },
    });

    expect(result.snapshotVersion).toBe("9");
    expect(recorded.version).toMatchObject({
      rowSourceKind: "array",
      rowSourceExpression: "payload.data",
      labels: [
        { name: "appName", path: "appName", source: "event" },
        { name: "region", path: "region", source: "item" },
      ],
      timestampSource: null,
      timestampPath: null,
      timestampEncoding: null,
      timestampFailurePolicy: null,
    });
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

type DeleteFixture = {
  /** The live descriptor row the FOR UPDATE read returns, or null when gone. */
  row?: { id: string; revision: number } | null;
  /** Enabled metrics attached to the descriptor. */
  affected?: { id: string; name: string }[];
  /** Attachments of those metrics to some other active descriptor. */
  alternatives?: { definitionId: string }[];
  /** Whether the guarded update still matched the expected revision. */
  updated?: boolean;
};

/**
 * A narrower fake than `fakeDatabase`: soft deletion reads its own locked row,
 * then two scheduling queries that differ only by their join table, so the
 * fake answers by `from`/`innerJoin` pair.
 */
function fakeDeleteDatabase(trace: string[], fixture: DeleteFixture = {}) {
  const {
    row = { id: descriptorId, revision: 3 },
    affected = [],
    alternatives = [],
    updated = true,
  } = fixture;
  const applied: Record<string, unknown>[] = [];
  const tx = {
    execute: async () => { trace.push("scheduling-lock"); },
    select: () => {
      let table: unknown;
      let joined: unknown;
      const chain: Record<string, unknown> = {};
      const rows = () => {
        if (table === descriptors) return row ? [row] : [];
        if (table === metricDefinitionDescriptors) {
          return joined === descriptors ? alternatives : affected;
        }
        return [];
      };
      for (const method of ["from", "innerJoin", "leftJoin", "where", "for", "limit", "orderBy"]) {
        chain[method] = (first: unknown) => {
          if (method === "from") table = first;
          if (method === "innerJoin") joined = first;
          return chain;
        };
      }
      chain.then = (resolve: (value: unknown) => unknown) => resolve(rows());
      return chain;
    },
    update: (table: unknown) => {
      if (table !== descriptors) {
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
      }
      return {
        set: (values: Record<string, unknown>) => {
          applied.push(values);
          return {
            where: () => ({
              returning: async () => {
                trace.push("descriptor-update");
                return updated ? [{ descriptorId, revision: values.revision }] : [];
              },
            }),
          };
        },
      };
    },
  } as unknown as DatabaseTransaction;
  const database = {
    transaction: async (callback: (tx: DatabaseTransaction) => Promise<unknown>) => {
      trace.push("begin");
      const result = await callback(tx);
      trace.push("commit");
      return result;
    },
  } as unknown as Database;
  return { database, applied };
}

describe("descriptor soft deletion", () => {
  test("hides the descriptor, bumps its revision once, and bumps the snapshot once", async () => {
    const trace: string[] = [];
    const { database, applied } = fakeDeleteDatabase(trace);

    const result = await softDeleteDescriptorUsing(database, descriptorId, 3);

    expect(result.value).toEqual({ descriptorId, revision: 4 });
    expect(result.snapshotVersion).toBe("9");
    expect(applied).toHaveLength(1);
    expect(applied[0]?.enabled).toBe(false);
    expect(applied[0]?.deletedAt).toBeInstanceOf(Date);
    expect(applied[0]?.revision).toBe(4);
    expect(applied[0]?.updatedAt).toEqual(applied[0]?.deletedAt as Date);
    expect(trace).toEqual(["begin", "scheduling-lock", "descriptor-update", "version-bump", "commit"]);
  });

  test("refuses a stale revision without writing or bumping", async () => {
    const trace: string[] = [];
    const { database, applied } = fakeDeleteDatabase(trace, { row: { id: descriptorId, revision: 5 } });

    await expect(softDeleteDescriptorUsing(database, descriptorId, 3))
      .rejects.toThrow("Descriptor was changed by another request");
    expect(applied).toEqual([]);
    expect(trace).toEqual(["begin", "scheduling-lock"]);
  });

  test("reports a missing or already deleted descriptor as not found", async () => {
    const trace: string[] = [];
    const { database, applied } = fakeDeleteDatabase(trace, { row: null });

    await expect(softDeleteDescriptorUsing(database, descriptorId, 3))
      .rejects.toThrow("descriptor not found");
    expect(applied).toEqual([]);
    expect(trace).toEqual(["begin", "scheduling-lock"]);
  });

  test("blocks deletion that would unschedule enabled metrics and names only those metrics", async () => {
    const trace: string[] = [];
    const covered = "33333333-3333-3333-3333-333333333333";
    const { database, applied } = fakeDeleteDatabase(trace, {
      affected: [
        { id: definitionId, name: "checkout latency" },
        { id: covered, name: "checkout volume" },
      ],
      alternatives: [{ definitionId: covered }],
    });

    const error = await softDeleteDescriptorUsing(database, descriptorId, 3).catch((thrown) => thrown);

    expect(error).toBeInstanceOf(ApplicationError);
    expect((error as ApplicationError).code).toBe("lifecycle_conflict");
    expect((error as ApplicationError).message).toBe("Deleting this descriptor would unschedule enabled metrics");
    expect((error as ApplicationError).details).toEqual({
      definitions: [{ id: definitionId, name: "checkout latency" }],
    });
    expect(applied).toEqual([]);
    expect(trace).toEqual(["begin", "scheduling-lock"]);
  });

  test("allows deletion when another active descriptor still schedules every enabled metric", async () => {
    const trace: string[] = [];
    const { database, applied } = fakeDeleteDatabase(trace, {
      affected: [{ id: definitionId, name: "checkout latency" }],
      alternatives: [{ definitionId }],
    });

    const result = await softDeleteDescriptorUsing(database, descriptorId, 3);

    expect(result.value).toEqual({ descriptorId, revision: 4 });
    expect(applied[0]?.enabled).toBe(false);
    expect(trace).toContain("version-bump");
  });

  test("keeps the disable path's existing lifecycle message", async () => {
    const trace: string[] = [];
    const { database } = fakeDeleteDatabase(trace, {
      affected: [{ id: definitionId, name: "checkout latency" }],
    });

    await expect(setDescriptorEnabledUsing(database, descriptorId, false, 3))
      .rejects.toThrow("Disabling this descriptor would unschedule enabled definitions");
  });
});

describe("archive retention", () => {
  test("rejects unsupported retention before mutating the descriptor", async () => {
    const trace: string[] = [];
    for (const archiveRetentionHours of [0, -1, 2, 1.5, 720, "24", true]) {
      await expect(createDescriptorUsing(fakeDatabase(trace), {
        name: "archived", selectors: [selector], timestampSource: wallClock,
        archiveRetentionHours: archiveRetentionHours as number,
      })).rejects.toBeInstanceOf(ApplicationError);
    }
    expect(trace).toEqual([]);
  });
  test("accepts opt-out and bounded archival periods", async () => {
    for (const archiveRetentionHours of [null, 1, 24, 168]) {
      await createDescriptorUsing(fakeDatabase([]), {
        name: "archived", selectors: [selector], timestampSource: wallClock, archiveRetentionHours,
      });
    }
  });
});
