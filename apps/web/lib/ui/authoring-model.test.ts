import { describe, expect, test } from "bun:test";

import {
  definitionDraftSchema,
  descriptorDraftSchema,
  isBreakingDefinitionEdit,
  labelOutputName,
  keyBindingFromSelection,
  moveItem,
  nextLabelOutputName,
  selectionFromKeyBinding,
  taggedScalarFromKeyValue,
  type DefinitionDraftModel,
} from "./authoring-model";

const definition: DefinitionDraftModel = {
  namespaceId: "018f47a8-20cf-7af7-8f14-4fe57df09800",
  name: "latency",
  description: "",
  enabled: true,
  descriptors: [{ descriptorId: "descriptor" }],
  valueExpression: "duration_ms",
  filterExpression: "",
  valueType: "numeric",
  rowSource: { kind: "event" },
  granularitySeconds: "30",
  labels: [{ name: "region", path: "context.region", source: "event" }],
  timestampSource: { kind: "wallClock" },
};

/** One wall-clock descriptor, the shape `isBreakingDefinitionEdit` reads. */
const wallClockDescriptor = {
  id: "descriptor",
  timestampSource: "wall_clock" as const,
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
};
const fieldDescriptor = {
  id: "field-descriptor",
  timestampSource: "field" as const,
  timestampPath: "payload.at",
  timestampEncoding: "epoch_millis" as const,
  timestampFailurePolicy: "wall_clock_fallback" as const,
};

describe("authoring form model", () => {
  test("preserves selector and label order when moving items", () => {
    expect(moveItem(["first", "second", "third"], 2, 0)).toEqual(["third", "first", "second"]);
    expect(moveItem(["first"], 0, 2)).toEqual(["first"]);
  });

  test("accepts canonical decimal strings without coercing unsafe integers", () => {
    expect(descriptorDraftSchema.safeParse({
      name: "Checkout",
      selectors: [{ path: "payload.amount", expected: { type: "number", value: "9007199254740993" } }],
      timestampSource: { kind: "wallClock" },
    }).success).toBeTrue();
  });

  test("accepts JSON object keys beyond JavaScript identifiers", () => {
    expect(descriptorDraftSchema.safeParse({
      name: "Checkout",
      selectors: [{ path: "$.payload.event-name", expected: { type: "string", value: "paid" } }],
      timestampSource: { kind: "wallClock" },
    }).success).toBeTrue();
  });

  test("rejects lossy decimal forms and unsupported paths", () => {
    expect(descriptorDraftSchema.safeParse({
      name: "Checkout",
      selectors: [{ path: "items[0].amount", expected: { type: "number", value: "1.0" } }],
      timestampSource: { kind: "wallClock" },
    }).error?.issues.map(({ path, message }) => [path.join("."), message])).toEqual([
      ["selectors.0.path", "Use a dotted object path without arrays or wildcards."],
      ["selectors.0.value", "Use a canonical decimal without an exponent, trailing zero, or unsafe rounding."],
    ]);
  });

  test("proposes the final path segment as a label output name", () => {
    expect(labelOutputName("context.appName")).toBe("appName");
    expect(labelOutputName("$.context.region")).toBe("region");
    expect(labelOutputName("")).toBe("");
  });


  test("keeps a label display-name override while its path changes", () => {
    expect(nextLabelOutputName("appName", "context.appName", "context.serviceName")).toBe("serviceName");
    expect(nextLabelOutputName("application", "context.appName", "context.serviceName")).toBeNull();
    expect(nextLabelOutputName("f", "f", "")).toBe("");
    expect(nextLabelOutputName("", "", "appName")).toBe("appName");
  });

  test("shows refinement and identity edits as breaking but coarsening as continuous", () => {
    const current = {
      valueExpression: "duration_ms", valueType: "numeric" as const,
      rowSource: { kind: "event" } as const,
      labels: [{ name: "region", path: "context.region", source: "event" as const }], granularitySeconds: 30,
      timestampSource: "wall_clock" as const, timestampPath: null, timestampEncoding: null,
      timestampFailurePolicy: null, descriptors: [{ id: "descriptor" }],
    };
    const descriptors = [wallClockDescriptor, fieldDescriptor];
    expect(isBreakingDefinitionEdit(current, { ...definition, granularitySeconds: "60" }, descriptors)).toBeFalse();
    expect(isBreakingDefinitionEdit(current, { ...definition, granularitySeconds: "5" }, descriptors)).toBeTrue();
    expect(isBreakingDefinitionEdit(current, { ...definition, valueExpression: "latency_ms" }, descriptors)).toBeTrue();
    expect(isBreakingDefinitionEdit(current, { ...definition, labels: [{ name: "zone", path: "context.zone", source: "event" }] }, descriptors)).toBeTrue();
    expect(isBreakingDefinitionEdit(current, {
      ...definition,
      rowSource: { kind: "array", expression: "payload.data" },
      valueExpression: "item.value",
    }, descriptors)).toBeTrue();
  });

  test("array selection changes mint an identity while surrounding whitespace does not", () => {
    const current = {
      ...definition, rowSource: {kind:"array" as const,expression:"results"},
      granularitySeconds:30, timestampSource:"wall_clock" as const,
      timestampPath:null,timestampEncoding:null,timestampFailurePolicy:null,
      descriptors:[{id:"descriptor"}],
    };
    const draft = {...definition, rowSource:{kind:"array" as const,expression:" results "}};
    expect(isBreakingDefinitionEdit(current,draft,[wallClockDescriptor])).toBeFalse();
    expect(isBreakingDefinitionEdit(current,{...draft,rowSource:{kind:"array",expression:"filter(results, #.won)"}},[wallClockDescriptor])).toBeTrue();
  });

  test("treats setting, clearing, and re-inheriting a timestamp override as breaking", () => {
    const descriptors = [wallClockDescriptor, fieldDescriptor];
    const inheriting = {
      valueExpression: "duration_ms", valueType: "numeric" as const,
      rowSource: { kind: "event" } as const,
      labels: [{ name: "region", path: "context.region", source: "event" as const }], granularitySeconds: 30,
      timestampSource: null, timestampPath: null, timestampEncoding: null,
      timestampFailurePolicy: null, descriptors: [{ id: "descriptor" }],
    };
    const inheritingDraft: DefinitionDraftModel = { ...definition, timestampSource: null };

    // Inheriting wall clock and overriding to wall clock resolve to the same
    // policy, but the metric switches which thing owns it.
    expect(isBreakingDefinitionEdit(inheriting, inheritingDraft, descriptors)).toBeFalse();
    expect(isBreakingDefinitionEdit(inheriting, definition, descriptors)).toBeTrue();

    // Re-pointing an inheriting metric at a descriptor whose default reads a
    // different field changes what its stored points mean.
    expect(isBreakingDefinitionEdit(
      inheriting,
      { ...inheritingDraft, descriptors: [{ descriptorId: "field-descriptor" }] },
      descriptors,
    )).toBeTrue();

    // An explicit override is unaffected by which descriptors are selected.
    const overridden = { ...inheriting, timestampSource: "wall_clock" as const };
    expect(isBreakingDefinitionEdit(
      overridden,
      { ...definition, descriptors: [{ descriptorId: "field-descriptor" }] },
      descriptors,
    )).toBeFalse();
  });

  test("treats a binding change as continuous because it selects events, not meaning", () => {
    const current = {
      valueExpression: "duration_ms", valueType: "numeric" as const,
      rowSource: { kind: "event" } as const,
      labels: [{ name: "region", path: "context.region", source: "event" as const }], granularitySeconds: 30,
      timestampSource: "wall_clock" as const, timestampPath: null, timestampEncoding: null,
      timestampFailurePolicy: null, descriptors: [{ id: "descriptor" }],
    };
    const bound: DefinitionDraftModel = {
      ...definition,
      descriptors: [{ descriptorId: "descriptor", keyBinding: [{ path: "eventName", values: [{ type: "string", value: "login" }] }] }],
    };
    expect(isBreakingDefinitionEdit(current, bound, [wallClockDescriptor])).toBeFalse();
  });

  test("keeps catalog number text verbatim so unsafe integers and decimals survive", () => {
    expect(taggedScalarFromKeyValue("9007199254740993")).toEqual({ type: "number", value: "9007199254740993" });
    expect(taggedScalarFromKeyValue("42.5")).toEqual({ type: "number", value: "42.5" });
    expect(taggedScalarFromKeyValue("\"login\"")).toEqual({ type: "string", value: "login" });
    expect(taggedScalarFromKeyValue("true")).toEqual({ type: "boolean", value: true });
    expect(taggedScalarFromKeyValue("null")).toEqual({ type: "null" });
    expect(taggedScalarFromKeyValue("1.0")).toBeNull();
    expect(taggedScalarFromKeyValue("{\"a\":1}")).toBeNull();
  });

  test("binds only the paths an operator narrowed and round-trips them back", () => {
    expect(keyBindingFromSelection({ eventName: [], appName: [] })).toBeUndefined();
    const binding = keyBindingFromSelection({ eventName: ["\"login\"", "\"logout\""], appName: [], orderId: ["9007199254740993"] });
    expect(binding).toEqual([
      { path: "eventName", values: [{ type: "string", value: "login" }, { type: "string", value: "logout" }] },
      { path: "orderId", values: [{ type: "number", value: "9007199254740993" }] },
    ]);
    expect(selectionFromKeyBinding(binding)).toEqual({ eventName: ["\"login\"", "\"logout\""], orderId: ["9007199254740993"] });
    expect(selectionFromKeyBinding(undefined)).toEqual({});
  });

  test("validates ordered unique labels, custom granularity, timestamp path, and scheduling", () => {
    const issues = new Map(
      definitionDraftSchema.safeParse({
        ...definition,
        descriptors: [],
        granularitySeconds: "2.5",
        labels: [{ name: "region", path: "region", source: "event" }, { name: "region", path: "items[*]", source: "event" }],
        timestampSource: { kind: "field", path: "events[0].at", encoding: "iso8601", onFailure: "rejectOutput" },
      }).error?.issues.map(({ path, message }) => [path.join("."), message] as const) ?? [],
    );
    expect(issues.get("descriptors")).toContain("active descriptor");
    expect(issues.get("granularitySeconds")).toContain("whole number");
    expect(issues.get("labels.1.name")).toContain("unique");
    expect(issues.get("labels.1.path")).toContain("dotted");
    expect(issues.get("timestampSource.path")).toContain("dotted");
  });
  test("round-trips an array row source and event/item label scopes", () => {
    const arrayDraft = {
      ...definition,
      valueExpression: "item.value",
      rowSource: { kind: "array" as const, expression: "data" },
      labels: [
        { name: "appName", path: "appName", source: "event" as const },
        { name: "region", path: "region", source: "item" as const },
      ],
    };
    const result = definitionDraftSchema.safeParse(arrayDraft);
    expect(result.success).toBeTrue();
    if (result.success) {
      expect(result.data.rowSource).toEqual({ kind: "array", expression: "data" });
      expect(result.data.labels).toEqual(arrayDraft.labels);
    }
  });

  test("rejects an item-scoped label when the row source is scalar", () => {
    const result = definitionDraftSchema.safeParse({
      ...definition,
      labels: [{ name: "region", path: "region", source: "item" }],
    });
    expect(result.success).toBeFalse();
    expect(result.error?.issues).toContainEqual({
      code: "custom",
      path: ["labels", 0, "source"],
      message: "Item labels require an array row source.",
    });
  });


  test("uses the shared metric-name message without truncating input", () => {
    const invalidName = `a${"1".repeat(63)}`;
    const result = definitionDraftSchema.safeParse({ ...definition, name: invalidName });
    expect(result.success).toBeFalse();
    expect(result.error?.issues.find(({ path }) => path.join(".") === "name")?.message).toBe(
      "Use 1–63 lowercase letters, digits, and single underscores; start with a letter and end with a letter or digit.",
    );
    expect(invalidName).toHaveLength(64);
  });

  test("rejects associating one descriptor twice", () => {
    const issues = definitionDraftSchema.safeParse({
      ...definition,
      descriptors: [{ descriptorId: "descriptor" }, { descriptorId: "descriptor", keyBinding: [{ path: "eventName", values: [{ type: "string", value: "login" }] }] }],
    }).error?.issues ?? [];
    expect(issues.map(({ path }) => path.join("."))).toEqual(["descriptors"]);
    expect(issues[0]?.message).toContain("at most once");
  });
});
