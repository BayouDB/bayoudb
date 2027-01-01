import { describe, expect, test } from "bun:test";

import { MAX_DERIVED_FORMULA_NODES } from "../db/metadata-types";
import { ApplicationError } from "../errors/application-error";
import { parseDerivedMetricDraft, parseDerivedPreviewQuery, validateDerivedDraftShape } from "./draft";

const SOURCE_A_DEFINITION = "11111111-1111-4111-8111-111111111111";
const SOURCE_A_VERSION = "aaaaaaaa-1111-4111-8111-111111111111";
const SOURCE_B_DEFINITION = "22222222-2222-4222-8222-222222222222";
const SOURCE_B_VERSION = "bbbbbbbb-2222-4222-8222-222222222222";
const REGION = "d0000000-0000-4000-8000-000000000001";
const NAMESPACE_ID = "e0000000-0000-4000-8000-000000000001";

/** The wire body a wizard publishes: sparse slots `[6, 1]`, driver 6. */
function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    namespaceId: NAMESPACE_ID,
    name: "error_share",
    outputUnit: "percent",
    driverSlot: 6,
    outputDimensions: [
      { id: REGION, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: true },
    ],
    inputs: [
      {
        slot: 6,
        alias: "errors",
        sourceDefinitionId: SOURCE_A_DEFINITION,
        sourceMetricVersionId: SOURCE_A_VERSION,
        aggregation: "sum",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [{ label: "datacenter", op: "in", values: ["iad"] }],
        labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "datacenter" }],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "zero",
      },
      {
        slot: 1,
        alias: "successes",
        sourceDefinitionId: SOURCE_B_DEFINITION,
        sourceMetricVersionId: SOURCE_B_VERSION,
        aggregation: "sum",
      },
    ],
    formulaAst: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } },
    ...overrides,
  };
}

/** The wire body of the smallest legal metric: one input, no dimensions. */
function singleInputBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return body({
    name: "requests_per_hundred",
    driverSlot: 6,
    outputDimensions: [],
    inputs: [
      {
        slot: 6,
        alias: "requests",
        sourceDefinitionId: SOURCE_A_DEFINITION,
        sourceMetricVersionId: SOURCE_A_VERSION,
        aggregation: "sum",
        aggregationConfirmed: true,
      },
    ],
    formulaAst: { kind: "binary", op: "*", left: { kind: "input", slot: 6 }, right: { kind: "constant", value: 100 } },
    ...overrides,
  });
}

function fieldsOf(run: () => unknown): Record<string, string[]> {
  try {
    run();
  } catch (error) {
    if (error instanceof ApplicationError) return error.fieldErrors ?? {};
    throw error;
  }
  throw new Error("expected a validation error");
}

describe("parseDerivedMetricDraft", () => {
  test("parses a well-formed body, preserving sparse slot order", () => {
    const draft = parseDerivedMetricDraft(body());
    expect(draft.inputs.map((input) => input.slot)).toEqual([6, 1]);
    expect(draft.driverSlot).toBe(6);
    expect(draft.inputs[0]!.filters).toEqual([{ label: "datacenter", op: "in", values: ["iad"] }]);
    expect(draft.formulaAst).toEqual({
      kind: "binary",
      op: "+",
      left: { kind: "input", slot: 6 },
      right: { kind: "input", slot: 1 },
    });
  });

  test("accepts one input scaled by a constant, all the way through publish validation", () => {
    const draft = parseDerivedMetricDraft(singleInputBody());
    expect(draft.inputs.map((input) => input.slot)).toEqual([6]);
    expect(draft.driverSlot).toBe(6);
    expect(validateDerivedDraftShape(draft, "publish")).toEqual({});
  });

  test("permits noncanonical names in previews but blocks publication", () => {
    const draft = parseDerivedMetricDraft(singleInputBody({ name: "Checkout latency" }));
    expect(validateDerivedDraftShape(draft, "alignment_preview").name).toBeUndefined();
    expect(validateDerivedDraftShape(draft, "calculation_preview").name).toBeUndefined();
    expect(validateDerivedDraftShape(draft, "publish").name).toEqual([
      "Use 1–63 lowercase letters, digits, and single underscores; start with a letter and end with a letter or digit.",
    ]);
  });

  test("a lone input still has to appear in the formula", () => {
    const draft = parseDerivedMetricDraft(singleInputBody({ formulaAst: { kind: "constant", value: 100 } }));
    expect(validateDerivedDraftShape(draft, "publish").formulaAst?.join(" ")).toContain("does not use configured slot 6");
  });

  test("defaults enabled, aggregationConfirmed, missingPolicy, and the draft-only arrays", () => {
    const draft = parseDerivedMetricDraft(body());
    expect(draft.enabled).toBe(true);
    const successes = draft.inputs[1]!;
    expect(successes.aggregationConfirmed).toBe(false);
    expect(successes.missingPolicy).toBe("omit");
    expect(successes.filters).toEqual([]);
    expect(successes.labelMappings).toEqual([]);
    expect(successes.confirmedBroadcastDimensionIds).toEqual([]);
  });

  test("normalizes blank description and output unit to null", () => {
    const draft = parseDerivedMetricDraft(body({ description: "   ", outputUnit: "" }));
    expect(draft.description).toBeNull();
    expect(draft.outputUnit).toBeNull();
  });

  test("drops a percentile level that no percentile aggregation asked for", () => {
    const draft = parseDerivedMetricDraft(body());
    expect(draft.inputs[0]!.percentileLevel).toBeNull();
  });

  test("rejects a non-object body", () => {
    expect(fieldsOf(() => parseDerivedMetricDraft([]))).toEqual({ body: ["must be a JSON object"] });
    expect(fieldsOf(() => parseDerivedMetricDraft(null))).toEqual({ body: ["must be a JSON object"] });
  });

  test.each([
    ["name", { name: 7 }, "name"],
    ["description", { description: 7 }, "description"],
    ["enabled", { enabled: "yes" }, "enabled"],
    ["outputUnit", { outputUnit: 3 }, "outputUnit"],
    ["driverSlot", { driverSlot: 1.5 }, "driverSlot"],
    ["inputs", { inputs: {} }, "inputs"],
    ["outputDimensions", { outputDimensions: "region" }, "outputDimensions"],
    ["formulaAst", { formulaAst: { kind: "modulo" } }, "formulaAst"],
  ])("rejects a malformed %s", (_label, override, field) => {
    expect(Object.keys(fieldsOf(() => parseDerivedMetricDraft(body(override))))).toContain(field);
  });

  test.each([
    ["a non-integer slot", { slot: "6" }],
    ["a non-string alias", { alias: 4 }],
    ["a non-UUID source definition", { sourceDefinitionId: "source-a" }],
    ["a non-UUID source version", { sourceMetricVersionId: "version-a" }],
    ["an unsupported aggregation", { aggregation: "median" }],
    ["a non-numeric percentile level", { percentileLevel: "0.9" }],
    ["a non-boolean aggregationConfirmed", { aggregationConfirmed: "yes" }],
    ["an unsupported missing policy", { missingPolicy: "interpolate" }],
  ])("rejects an input with %s", (_label, override) => {
    const fields = fieldsOf(() => parseDerivedMetricDraft(body({ inputs: [{ ...(body().inputs as Record<string, unknown>[])[0], ...override }] })));
    expect(fields.inputs?.length).toBeGreaterThan(0);
  });

  test("rejects an unsupported filter operator and a non-string filter value", () => {
    const first = (body().inputs as Record<string, unknown>[])[0]!;
    expect(fieldsOf(() => parseDerivedMetricDraft(body({
      inputs: [{ ...first, filters: [{ label: "dc", op: "like", values: ["a"] }] }],
    }))).filters).toBeDefined();
    expect(fieldsOf(() => parseDerivedMetricDraft(body({
      inputs: [{ ...first, filters: [{ label: "dc", op: "in", values: [1] }] }],
    }))).filters).toBeDefined();
  });

  test("rejects a label mapping without both halves", () => {
    const first = (body().inputs as Record<string, unknown>[])[0]!;
    const fields = fieldsOf(() => parseDerivedMetricDraft(body({
      inputs: [{ ...first, labelMappings: [{ outputDimensionId: REGION }] }],
    })));
    expect(fields.labelMappings).toBeDefined();
  });

  test.each([
    ["an id", { id: 1 }],
    ["a name", { name: null }],
    ["a driver label", { driverSourceLabelName: 5 }],
    ["a confirmation flag", { driverMappingConfirmed: "yes" }],
  ])("rejects a dimension with a malformed %s", (_label, override) => {
    const dimension = (body().outputDimensions as Record<string, unknown>[])[0]!;
    expect(fieldsOf(() => parseDerivedMetricDraft(body({ outputDimensions: [{ ...dimension, ...override }] }))).outputDimensions).toBeDefined();
  });

  test("reports every field error in one envelope rather than the first", () => {
    const fields = fieldsOf(() => parseDerivedMetricDraft(body({
      name: 7,
      enabled: "yes",
      driverSlot: "six",
      formulaAst: { kind: "nope" },
    })));
    expect(Object.keys(fields).sort()).toEqual(["driverSlot", "enabled", "formulaAst", "name"]);
  });

  test("requires a namespace UUID on the wire, with no default to fall back to", () => {
    expect(parseDerivedMetricDraft(body()).namespaceId).toBe(NAMESPACE_ID);
    // Even a preview body names its namespace: the catalog it may pin sources
    // from is decided by the scope, so there is nothing to preview without one.
    for (const namespaceId of [undefined, null, "", "default", 7]) {
      expect(fieldsOf(() => parseDerivedMetricDraft(body({ namespaceId }))).namespaceId).toEqual(["must be a UUID"]);
    }
  });

  test("a blank name is a shape the transport accepts, because a preview precedes naming", () => {
    expect(parseDerivedMetricDraft(body({ name: "" })).name).toBe("");
    expect(parseDerivedMetricDraft(body({ name: "   " })).name).toBe("");
  });

  test("rejects a formula deeper than the node budget instead of overflowing the stack", () => {
    let node: Record<string, unknown> = { kind: "input", slot: 6 };
    for (let depth = 0; depth < MAX_DERIVED_FORMULA_NODES * 200; depth += 1) {
      node = { kind: "negate", operand: node };
    }
    const fields = fieldsOf(() => parseDerivedMetricDraft(body({ formulaAst: node })));
    expect(fields.formulaAst).toEqual([`must contain at most ${MAX_DERIVED_FORMULA_NODES} nodes`]);
  });

  test("accepts a formula exactly at the node budget", () => {
    let node: Record<string, unknown> = { kind: "input", slot: 6 };
    for (let depth = 1; depth < MAX_DERIVED_FORMULA_NODES; depth += 1) {
      node = { kind: "negate", operand: node };
    }
    expect(parseDerivedMetricDraft(body({ formulaAst: node })).formulaAst.kind).toBe("negate");
  });
});

// ---------------------------------------------------------------------------
// Preview query
// ---------------------------------------------------------------------------

function query(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { from: "2026-01-01T00:00:00Z", to: "2026-01-01T01:00:00Z", ...overrides };
}

describe("parseDerivedPreviewQuery", () => {
  test("parses the shared query shape with the Query API's defaults", () => {
    expect(parseDerivedPreviewQuery(query())).toEqual({
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-01T01:00:00Z",
      bucketSeconds: undefined,
      groupBy: [],
      filters: [],
      seriesLimit: 100,
      pointLimit: 50_000,
      excludeInProgress: false,
    });
  });

  test("rejects a non-object query", () => {
    expect(fieldsOf(() => parseDerivedPreviewQuery("now"))).toEqual({ query: ["must be a JSON object"] });
  });

  test.each([
    ["a local timestamp", { from: "2026-01-01 00:00:00" }],
    ["an offset timestamp", { from: "2026-01-01T00:00:00+01:00" }],
    ["a non-canonical instant", { from: "2026-01-01T00:00:60Z" }],
  ])("rejects %s", (_label, override) => {
    expect(fieldsOf(() => parseDerivedPreviewQuery(query(override))).from).toBeDefined();
  });

  test("rejects an inverted and an oversized range", () => {
    expect(fieldsOf(() => parseDerivedPreviewQuery(query({ to: "2025-12-31T23:00:00Z" }))).range).toBeDefined();
    expect(fieldsOf(() => parseDerivedPreviewQuery(query({ to: "2026-03-01T00:00:00Z" }))).range).toBeDefined();
  });

  test.each([
    ["bucketSeconds", { bucketSeconds: 0 }],
    ["bucketSeconds", { bucketSeconds: 12.5 }],
    ["bucketSeconds", { bucketSeconds: 32 * 24 * 60 * 60 }],
    ["groupBy", { groupBy: ["region", "region"] }],
    ["groupBy", { groupBy: [""] }],
    ["groupBy", { groupBy: Array.from({ length: 33 }, (_, index) => `d${index}`) }],
    ["filters", { filters: Array.from({ length: 21 }, () => ({ label: "region", op: "in", values: ["a"] })) }],
    ["filters", { filters: [{ label: "region", op: "in", values: [] }] }],
    ["filters", { filters: [{ label: "region", op: "matches", values: ["a"] }] }],
    ["seriesLimit", { seriesLimit: 0 }],
    ["seriesLimit", { seriesLimit: 1001 }],
    ["pointLimit", { pointLimit: 50_001 }],
    ["excludeInProgress", { excludeInProgress: "true" }],
  ])("rejects an out-of-bounds %s", (field, override) => {
    expect(fieldsOf(() => parseDerivedPreviewQuery(query(override)))[field]).toBeDefined();
  });
});


test("whole-range preview forbids an interval and validates the selected mode", () => {
  const range = { from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T01:00:00.000Z", timeMode: "range" };
  expect(parseDerivedPreviewQuery(range).timeMode).toBe("range");
  expect(parseDerivedPreviewQuery(range).bucketSeconds).toBeUndefined();
  expect(() => parseDerivedPreviewQuery({ ...range, bucketSeconds: 30 })).toThrow();
  expect(() => parseDerivedPreviewQuery({ ...range, timeMode: "total" })).toThrow();
});

test("published catalog metadata has byte limits independent of stored filters", () => {
  const draft = parseDerivedMetricDraft(body({ outputUnit: "é".repeat(128) }));
  draft.inputs[0]!.filters[0]!.values = ["x".repeat(40000)];
  draft.inputs[1]!.aggregationConfirmed = true;
  draft.inputs[1]!.confirmedBroadcastDimensionIds = [REGION];
  expect(validateDerivedDraftShape(draft, "publish")).toEqual({});
  draft.outputUnit += "a";
  expect(validateDerivedDraftShape(draft, "publish").outputUnit).toBeDefined();
  draft.outputUnit = null;
  draft.inputs[0]!.alias = "a".repeat(129);
  expect(validateDerivedDraftShape(draft, "publish").inputs).toBeDefined();
  draft.inputs[0]!.alias = "a";
  draft.outputDimensions[0]!.name = "🚀".repeat(8192);
  expect(validateDerivedDraftShape(draft, "publish").outputDimensions).toBeDefined();
});
