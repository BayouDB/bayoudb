import { expect, test } from "bun:test";
import { blankDerivedState, type DerivedSourceVersion } from "./derived-authoring-model";
import { chooseOperand, chooseOperation, groupOperands, type Operation } from "./guided-equation";

const first: DerivedSourceVersion = {
  namespaceId: "default", definitionId: "requests", definitionName: "requests", sourceMetricVersionId: "v1",
  version: 1, valueType: "numeric", granularitySeconds: 30, labels: ["region", "platform"], isCurrent: true,
};
const second = { ...first, definitionId: "failures", definitionName: "failures", sourceMetricVersionId: "v2" };
const blank = blankDerivedState(first.namespaceId);

test("only pins a current source in this namespace and never fills the second slot first", () => {
  expect(chooseOperand(blank, "ratio", 0, { ...first, isCurrent: false })).toBe(blank);
  expect(chooseOperand(blank, "ratio", 0, { ...first, namespaceId: "another" })).toBe(blank);
  expect(chooseOperand(blank, "ratio", 1, second)).toBe(blank);
  expect(chooseOperand(blank, "sum", 0, { ...first, valueType: "string" }).draft.inputs[0]?.aggregation).toBe("approx_distinct");
});

test("switching to custom with a single metric does not inherit a percentage unit", () => {
  const partial = chooseOperand(blank, "percentage", 0, second);
  expect(partial.draft.outputUnit).toBeNull();
  expect(chooseOperand(partial, "percentage", 1, first).draft.outputUnit).toBe("%");
});

test("all guided operations use the real formula compiler and preserve pins", () => {
  const state = chooseOperand(chooseOperand(blank, "ratio", 0, second), "ratio", 1, first);
  const examples: Record<Operation, string> = {
    percentage: "failures / requests * 100", share: "failures / (failures + requests) * 100",
    ratio: "failures / requests", difference: "failures - requests", sum: "failures + requests",
  };
  for (const operation of Object.keys(examples) as Operation[]) {
    const next = chooseOperation(state, operation);
    expect(next.formulaCompilation.ok).toBe(true);
    expect(next.formulaText).toBe(examples[operation]);
    expect(next.draft.inputs).toEqual(state.draft.inputs);
  }
});

test("source replacement drops unavailable labels without broadcasting or losing shared labels", () => {
  const state = chooseOperand(chooseOperand(blank, "sum", 0, first), "sum", 1, second);
  expect(state.draft.outputDimensions).toHaveLength(0);
  const grouped = groupOperands(state, ["region", "platform"]);
  for (const slot of [0, 1] as const) {
    const replaced = chooseOperand(grouped, "sum", slot, {
      ...first, labels: ["region"], definitionId: "other", sourceMetricVersionId: "other",
    });
    expect(replaced.draft.outputDimensions.map(d => d.name)).toEqual(["region"]);
    for (const input of replaced.draft.inputs) {
      expect(input.labelMappings).toEqual([{ sourceLabelName: "region", outputDimensionId: replaced.draft.outputDimensions[0]!.id }]);
      expect(input.confirmedBroadcastDimensionIds).toEqual([]);
    }
    expect(replaced.formulaCompilation.ok).toBe(true);
  }
});
