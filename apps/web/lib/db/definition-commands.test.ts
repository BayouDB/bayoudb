import { describe, expect, test } from "bun:test";

import { ApplicationError } from "../errors/application-error";
import type { Database, DatabaseTransaction } from "./client";
import { createDefinitionAggregateUsing, type DefinitionDraft } from "./definition-commands";
import type { DefinitionDescriptor, DescriptorSelector } from "./metadata-types";

const DESCRIPTOR_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

function draft(overrides: Partial<DefinitionDraft> = {}): DefinitionDraft {
  return {
    name: "Checkout latency",
    enabled: false,
    descriptors: [{ descriptorId: DESCRIPTOR_ID }],
    valueExpression: "payload.durationMs",
    valueType: "numeric",
    granularitySeconds: 30,
    labels: [],
    timestampSource: { kind: "wallClock" },
    ...overrides,
  };
}

/**
 * A database that refuses to open a transaction. Validation rejections must be
 * decided before the mutation begins, so reaching this proves the draft was
 * accepted rather than that it was saved.
 */
const unusedDatabase = {
  transaction: () => {
    throw new Error("mutation must not begin for a rejected draft");
  },
} as unknown as Database;

type Recorded = { associations?: Array<Record<string, unknown>> };

/**
 * Enough of the Drizzle builder surface to walk one create through to its
 * association insert, with the descriptor rows `assertScheduling` reads supplied
 * up front.
 */
function fakeDatabase(
  descriptorRows: Array<{ id: string; selectors: DescriptorSelector[]; enabled: boolean }>,
  recorded: Recorded,
): Database {
  // Descriptors now carry a required default. These cases are about binding and
  // scheduling, so every fixture descriptor defaults to arrival time and the
  // drafts inherit or override without ambiguity.
  const withDefaults = descriptorRows.map((row) => ({
    ...row,
    timestampSource: "wall_clock" as const,
    timestampPath: null,
    timestampEncoding: null,
    timestampFailurePolicy: null,
  }));
  const rows = (value: unknown[]) => {
    const builder = {
      from: () => builder,
      where: () => builder,
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(value).then(resolve),
    };
    return builder;
  };
  let inserts = 0;
  const tx = {
    execute: async () => undefined,
    select: () => rows(withDefaults),
    insert: () => {
      inserts += 1;
      const table = inserts;
      return {
        values: (value: unknown) => {
          if (table === 3) recorded.associations = value as Array<Record<string, unknown>>;
          return {
            returning: async () => [table === 1
              ? { id: "definition", revision: 1 }
              : { id: "metric", version: 1 }],
            then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
          };
        },
      };
    },
    delete: () => ({ where: async () => undefined }),
    update: () => ({
      set: () => ({
        where: () => ({ returning: async () => [{ snapshotVersion: BigInt(7) }] }),
      }),
    }),
  } as unknown as DatabaseTransaction;
  return {
    transaction: async (callback: (value: DatabaseTransaction) => Promise<unknown>) => callback(tx),
  } as unknown as Database;
}

async function reject(input: DefinitionDraft, database: Database = unusedDatabase): Promise<ApplicationError> {
  try {
    await createDefinitionAggregateUsing(database, input, () => undefined);
  } catch (error) {
    if (error instanceof ApplicationError) return error;
    throw error;
  }
  throw new Error("expected the draft to be rejected");
}

describe("index binding validation", () => {
  test("rejects a repeated descriptor association", async () => {
    const error = await reject(draft({
      descriptors: [{ descriptorId: DESCRIPTOR_ID }, { descriptorId: DESCRIPTOR_ID }],
    }));

    expect(error.code).toBe("validation");
    expect(error.fieldErrors?.descriptors).toEqual(["must associate each descriptor at most once"]);
  });

  test("rejects an empty binding, an empty value set, and a repeated path", async () => {
    expect((await reject(draft({
      descriptors: [{ descriptorId: DESCRIPTOR_ID, keyBinding: [] }],
    }))).fieldErrors?.["descriptors.0.keyBinding"]).toBeDefined();

    expect((await reject(draft({
      descriptors: [{ descriptorId: DESCRIPTOR_ID, keyBinding: [{ path: "eventName", values: [] }] }],
    }))).fieldErrors?.["descriptors.0.keyBinding.0.values"]).toBeDefined();

    expect((await reject(draft({
      descriptors: [{
        descriptorId: DESCRIPTOR_ID,
        keyBinding: [
          { path: "eventName", values: [{ type: "string", value: "login" }] },
          { path: "eventName", values: [{ type: "string", value: "logout" }] },
        ],
      }],
    }))).fieldErrors?.["descriptors.0.keyBinding.1.path"]).toEqual(["must be bound at most once"]);
  });

  test("rejects a repeated value but keeps the two scalar tags distinct", async () => {
    const error = await reject(draft({
      descriptors: [{
        descriptorId: DESCRIPTOR_ID,
        keyBinding: [{
          path: "eventName",
          values: [{ type: "string", value: "login" }, { type: "string", value: "login" }],
        }],
      }],
    }));
    expect(error.fieldErrors?.["descriptors.0.keyBinding.0.values.1"]).toEqual(["must be unique within the path"]);

    // `"1"` and `1` are different bindings, exactly as they are different sample
    // keys, so both may sit in one value set.
    const recorded: Recorded = {};
    await createDefinitionAggregateUsing(
      fakeDatabase([{ id: DESCRIPTOR_ID, selectors: [{ path: "eventName" }], enabled: true }], recorded),
      draft({
        descriptors: [{
          descriptorId: DESCRIPTOR_ID,
          keyBinding: [{ path: "eventName", values: [{ type: "string", value: "1" }, { type: "number", value: "1" }] }],
        }],
      }),
      () => undefined,
    );
    expect(recorded.associations?.[0]?.keyBinding).toEqual([
      { path: "eventName", values: [{ type: "string", value: "1" }, { type: "number", value: "1" }] },
    ]);
  });

  test("rejects a JavaScript number and a non-canonical decimal", async () => {
    // A JS number would already have rounded 2^53+1 before validation could see
    // it, so the tag demands text and the text must be canonical.
    const numeric = await reject(draft({
      descriptors: [{
        descriptorId: DESCRIPTOR_ID,
        keyBinding: [{ path: "payload.orderId", values: [{ type: "number", value: 9007199254740993 } as never] }],
      }],
    }));
    expect(numeric.fieldErrors?.["descriptors.0.keyBinding.0.values.0"]).toBeDefined();

    for (const value of ["1e3", "+1", "01", "1.10", "-0", "1.".concat("0".repeat(28), "1")]) {
      const error = await reject(draft({
        descriptors: [{
          descriptorId: DESCRIPTOR_ID,
          keyBinding: [{ path: "payload.orderId", values: [{ type: "number", value }] }],
        }],
      }));
      expect(error.fieldErrors?.["descriptors.0.keyBinding.0.values.0"]).toBeDefined();
    }
  });

  test("caps one association's cross product at 1024 combinations", async () => {
    const values = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, index) => ({ type: "string" as const, value: `${prefix}${index}` }));
    const binding = (second: number) => [
      { path: "eventName", values: values(32, "e") },
      { path: "appName", values: values(second, "a") },
    ];

    const recorded: Recorded = {};
    await createDefinitionAggregateUsing(
      fakeDatabase(
        [{ id: DESCRIPTOR_ID, selectors: [{ path: "eventName" }, { path: "appName" }], enabled: true }],
        recorded,
      ),
      draft({ descriptors: [{ descriptorId: DESCRIPTOR_ID, keyBinding: binding(32) }] }),
      () => undefined,
    );
    expect(recorded.associations).toHaveLength(1);

    const error = await reject(draft({ descriptors: [{ descriptorId: DESCRIPTOR_ID, keyBinding: binding(33) }] }));
    expect(error.fieldErrors?.["descriptors.0.keyBinding"]).toEqual([
      "must not exceed 1024 value combinations",
    ]);
  });
});

describe("bindings validated against descriptor selectors", () => {
  const selectors: DescriptorSelector[] = [
    { path: "eventName" },
    { path: "appName", expected: { type: "string", value: "web" } },
  ];
  const bound = (path: string): DefinitionDescriptor[] => [{
    descriptorId: DESCRIPTOR_ID,
    keyBinding: [{ path, values: [{ type: "string", value: "login" }] }],
  }];

  test("rejects binding a match selector even on a disabled draft", async () => {
    // A disabled draft is exactly where this must be caught: the binding would
    // otherwise sit valid-looking until someone enabled the definition, long
    // after the authoring context that produced it.
    const database = fakeDatabase([{ id: DESCRIPTOR_ID, selectors, enabled: false }], {});
    const error = await reject(draft({ enabled: false, descriptors: bound("appName") }), database);

    expect(error.code).toBe("validation");
    expect(error.fieldErrors?.["descriptors.0.keyBinding.0.path"]).toEqual([
      "is a match selector, whose value is already pinned",
    ]);
  });

  test("rejects binding a path the descriptor does not declare", async () => {
    const database = fakeDatabase([{ id: DESCRIPTOR_ID, selectors, enabled: true }], {});
    const error = await reject(draft({ descriptors: bound("payload.region") }), database);

    expect(error.fieldErrors?.["descriptors.0.keyBinding.0.path"]).toEqual([
      "is not a selector of that descriptor",
    ]);
  });

  test("accepts a key selector binding on a disabled descriptor while the draft stays disabled", async () => {
    const recorded: Recorded = {};
    const result = await createDefinitionAggregateUsing(
      fakeDatabase([{ id: DESCRIPTOR_ID, selectors, enabled: false }], recorded),
      draft({ enabled: false, descriptors: bound("eventName") }),
      () => undefined,
    );

    expect(result.snapshotVersion).toBe("7");
    expect(recorded.associations).toEqual([{
      definitionId: "definition",
      descriptorId: DESCRIPTOR_ID,
      keyBinding: [{ path: "eventName", values: [{ type: "string", value: "login" }] }],
    }]);
  });

  test("still requires an active descriptor once the draft is enabled", async () => {
    const database = fakeDatabase([{ id: DESCRIPTOR_ID, selectors, enabled: false }], {});
    const error = await reject(draft({ enabled: true, descriptors: bound("eventName") }), database);

    expect(error.code).toBe("lifecycle_conflict");
    expect(error.message).toBe("Enabled definitions require at least one active descriptor");
  });

  test("persists SQL NULL for an unbound association", async () => {
    const recorded: Recorded = {};
    await createDefinitionAggregateUsing(
      fakeDatabase([{ id: DESCRIPTOR_ID, selectors, enabled: true }], recorded),
      draft({ enabled: true }),
      () => undefined,
    );

    // Not a JSON null and not an empty array: the check constraint rejects an
    // empty array so "unbound" has exactly one representation.
    expect(recorded.associations).toEqual([{
      definitionId: "definition",
      descriptorId: DESCRIPTOR_ID,
      keyBinding: null,
    }]);
  });
});
