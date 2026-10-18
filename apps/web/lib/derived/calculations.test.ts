import { expect, test } from "bun:test";
import { calculationErrors, calculationMetadata } from "./calculations";
import { parseDerivedMetricDraft, validateDerivedDraftShape, type DerivedMetricDraft } from "./draft";
import { derivedVersionSignature } from "../db/derived";
import { saveCalculation, removeCalculation, removeInput, stateFromDraft, setFormulaText } from "../ui/derived-authoring-model";

const id = "11111111-1111-4111-8111-111111111111";
function draft(): DerivedMetricDraft {
  return { namespaceId: id, name: "composed", description: null, enabled: true, outputUnit: null, driverSlot: 0, outputDimensions: [],
    inputs: [0,1].map(slot => ({ slot, alias: `source_${slot}`, sourceDefinitionId: id, sourceMetricVersionId: id,
      aggregation: "approx_distinct", percentileLevel: null, aggregationConfirmed: true, filters: [], labelMappings: [], confirmedBroadcastDimensionIds: [], missingPolicy: "omit" })),
    calculations: [{ slot: 8, alias: "overlap", operation: { kind: "set", output: "intersection_ratio" }, inputSlots: [0,1] }],
    formulaAst: { kind: "input", slot: 8 } };
}
test("analysis-only and mixed arithmetic use transitive source dependencies", () => {
  const d = parseDerivedMetricDraft(draft());
  expect(validateDerivedDraftShape(d, "publish")).toEqual({});
  d.formulaAst = { kind: "binary", op: "/", left: { kind: "input", slot: 8 }, right: { kind: "input", slot: 0 } };
  expect(validateDerivedDraftShape(d, "publish")).toEqual({});
  d.formulaAst = { kind: "input", slot: 0 };
  expect(validateDerivedDraftShape(d, "publish").formulaAst).toContain("does not use calculation overlap");
});
test("strict transport rejects unknown settings, recursion, and out-of-budget calculation slots", () => {
  for (const patch of [{ inputSlots: [8,0] }, { slot: 16 }, { alias: "bad-name" }, { sql: "SELECT 1" }, { bucketSeconds: 0 }]) {
    const d = draft();
    expect(() => parseDerivedMetricDraft({ ...d, calculations: [{ ...d.calculations![0], ...patch }] })).toThrow();
  }
});
test("validation rejects wrong types, different dimension mappings, duplicate aliases and invalid shapes", () => {
  const d = draft(), c = d.calculations![0]!;
  expect(calculationErrors(d.inputs, [c, { ...c, slot: 9 }]).join(" ")).toContain("unique");
  expect(calculationErrors(d.inputs, [{ ...c, inputSlots: [0] }]).join(" ")).toContain("two sources");
  expect(calculationErrors(d.inputs, [{ ...c, operation: { kind: "correlation" }, bucketSeconds: 30 }]).join(" ")).toContain("numeric");
  expect(calculationErrors(d.inputs, [{ ...c, operation: { kind: "slo", output: "compliance", objective: .99 } }]).join(" ")).toContain("count or sum");
  d.inputs[0]!.labelMappings = [{ outputDimensionId: "r", sourceLabelName: "region" }];
  expect(calculationErrors(d.inputs, [c]).join(" ")).toContain("same result dimensions");
  d.inputs[1]!.labelMappings = [{ outputDimensionId: "r", sourceLabelName: "datacenter" }];
  expect(calculationErrors(d.inputs, [c])).toEqual([]);
});
test("calculation edits mint versions and reopening retains editable aliases", () => {
  const d = draft();
  const signature = derivedVersionSignature(d);
  let state = stateFromDraft(d);
  expect(state.formulaText).toBe("overlap");
  expect(state.formulaCompilation.ok).toBe(true);
  state = saveCalculation(state, { ...d.calculations![0]!, alias: "returning" });
  expect(state.formulaText).toBe("returning");
  expect(derivedVersionSignature(state.draft)).not.toBe(signature);
  state = setFormulaText(state, "returning / source_0");
  expect(state.formulaCompilation.ok).toBe(true);
  state = removeCalculation(state, 8);
  expect(state.formulaCompilation.ok).toBe(false);
});
test("choosing an analysis output infers units and public metadata excludes source settings", () => {
  const d = draft();
  const state = saveCalculation(stateFromDraft(d), d.calculations![0]!, true);
  expect(state.draft.outputUnit).toBe("percentunit");
  expect(calculationMetadata(d.calculations)).toEqual({ analysis: { notices: [expect.stringContaining("Approximate")] } });
  expect(calculationMetadata([{ slot: 8, alias: "slope", operation: { kind: "trend", output: "slope" }, inputSlots: [0], bucketSeconds: 30 }]).analysis?.timeMode).toBe("range");
});

test("JSONB key order does not mint a new equation version", () => {
  const d = draft();
  d.formulaAst = { kind: "binary", op: "*", left: { kind: "input", slot: 8 }, right: { kind: "constant", value: 100 } };
  const reversed = (value: unknown): unknown => Array.isArray(value) ? value.map(reversed) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([k,v]) => [k,reversed(v)])) : value;
  expect(derivedVersionSignature(reversed(d) as DerivedMetricDraft)).toBe(derivedVersionSignature(d));
});

test("removing a source removes its dependent analyses before its slot can be reused", () => {
  const state = removeInput(stateFromDraft(draft()), 1);
  expect(state.draft.calculations).toEqual([]);
  expect(state.formulaText).toBe("");
  expect(state.formulaCompilation.ok).toBe(false);
});
