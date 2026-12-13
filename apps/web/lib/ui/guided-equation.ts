import { createClientId } from "./client-id";
import {
  addConfiguredInput, applyExactNameAlignment, defaultAggregationFor, seedBaseMetricDimensions,
  setFormulaText, suggestAlias, updateConfiguredInput,
  type DerivedAuthoringState, type DerivedInputEditorValue, type DerivedSourceVersion,
} from "./derived-authoring-model";

export const operations = {
  percentage: {
    name: "Percentage", roles: ["Part", "Total"], notation: "A ÷ B × 100",
    example: "12 failed requests out of 200 requests", result: "6%",
    description: "Use a total that already includes the part.",
    formula: (a: string, b: string) => `${a} / ${b} * 100`,
  },
  share: {
    name: "Share", roles: ["Part", "Remainder"], notation: "A ÷ (A + B) × 100",
    example: "12 failed requests and 188 successful ones", result: "6%",
    description: "Use two separate groups that add up to the whole.",
    formula: (a: string, b: string) => `${a} / (${a} + ${b}) * 100`,
  },
  ratio: {
    name: "Ratio", roles: ["Numerator", "Denominator"], notation: "A ÷ B",
    example: "300 orders across 120 customers", result: "2.5 per customer",
    description: "Divide one measure by another, such as orders per customer.",
    formula: (a: string, b: string) => `${a} / ${b}`,
  },
  difference: {
    name: "Difference", roles: ["Starting value", "Subtract"], notation: "A − B",
    example: "240 purchases minus 8 refunds", result: "232 purchases",
    description: "Subtract the second value from the first.",
    formula: (a: string, b: string) => `${a} - ${b}`,
  },
  sum: {
    name: "Sum", roles: ["First value", "Second value"], notation: "A + B",
    example: "320 mobile visits plus 50 desktop visits", result: "370 visits",
    description: "Combine two values in the same unit.",
    formula: (a: string, b: string) => `${a} + ${b}`,
  },
} as const;
export type Operation = keyof typeof operations;

export function chooseOperation(state: DerivedAuthoringState, operation: Operation) {
  const [first, second] = state.draft.inputs;
  const unit = first && second && (operation === "percentage" || operation === "share") ? "%" : null;
  // Preserve a unit explicitly entered in Review.
  const outputUnit = state.draft.outputUnit && state.draft.outputUnit !== "%" ? state.draft.outputUnit : unit;
  return setFormulaText({ ...state, draft: { ...state.draft, outputUnit } },
    first && second ? operations[operation].formula(first.alias, second.alias) : "");
}

export function chooseOperand(
  state: DerivedAuthoringState,
  operation: Operation,
  index: 0 | 1,
  source: DerivedSourceVersion,
  aggregation = defaultAggregationFor(source.valueType),
) {
  if (source.namespaceId !== state.draft.namespaceId || !source.isCurrent || index > state.draft.inputs.length) return state;
  const current = state.draft.inputs[index];
  const value: DerivedInputEditorValue = {
    alias: suggestAlias(source.definitionName, state.draft.inputs.filter(i => i !== current).map(i => i.alias)),
    source, aggregation, percentileLevel: null, filters: [], missingPolicy: "omit",
  };
  const updated = current ? updateConfiguredInput(state, current.slot, value) : addConfiguredInput(state, value);
  const repinned = current && current.sourceMetricVersionId !== source.sourceMetricVersionId;
  const groups = state.draft.outputDimensions.map(d => d.name).filter(label => source.labels.includes(label));
  return chooseOperation(repinned ? groupOperands(updated, groups) : updated, operation);
}

/** The caller offers only the intersection of both versions' declared labels. */
export function groupOperands(state: DerivedAuthoringState, labels: string[]) {
  const second = state.draft.inputs[1];
  if (!second) return state;
  const next = seedBaseMetricDimensions(state, labels, createClientId);
  return applyExactNameAlignment(next, second.slot, labels);
}
