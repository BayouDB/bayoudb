import { z } from "zod";
import { analysisOperationSchema } from "../query/analysis-contract";
import type { DerivedCalculation, DerivedFormulaNode, DerivedLabelMapping } from "../db/metadata-types";
import { formulaSlots } from "./formula";

export const calculationSchema = z.object({
  slot: z.number().int().min(8).max(15),
  alias: z.string().trim().regex(/^[a-z_][a-z0-9_]*$/),
  operation: analysisOperationSchema,
  inputSlots: z.array(z.number().int().min(0).max(7)).min(1).max(2),
  bucketSeconds: z.number().int().positive().max(31 * 86400).optional(),
}).strict();

export function scalarCalculation(calculation: DerivedCalculation): boolean {
  const op = calculation.operation;
  return op.kind === "correlation" || (op.kind === "trend" && op.output !== "line");
}

export function calculationSymbols(draft: { inputs: readonly { slot: number; alias: string }[]; calculations?: readonly DerivedCalculation[] }) {
  return [...draft.inputs, ...(draft.calculations ?? [])];
}

export function calculationErrors(inputs: readonly { slot: number; alias: string; aggregation: string; labelMappings: DerivedLabelMapping[] }[], calculations: readonly DerivedCalculation[]): string[] {
  const errors: string[] = [];
  const slots = new Set(inputs.map(i => i.slot));
  const aliases = new Set(inputs.map(i => i.alias));
  if (calculations.length > 8) errors.push("Use at most eight analysis calculations.");
  for (const c of calculations) {
    if (!calculationSchema.safeParse(c).success) { errors.push("Invalid analysis calculation settings."); continue; }
    if (slots.has(c.slot) || aliases.has(c.alias)) errors.push(`${c.alias}: calculation slots and names must be unique.`);
    slots.add(c.slot); aliases.add(c.alias);
    const op = c.operation;
    if (c.inputSlots.length !== (op.kind === "trend" ? 1 : 2)) errors.push(`${c.alias}: choose ${op.kind === "trend" ? "one source" : "two sources"}.`);
    if (op.kind === "trend" && (op.output === "time_to_threshold") !== (op.threshold !== undefined)) errors.push(`${c.alias}: only threshold time requires an upper threshold.`);
    if (scalarCalculation(c) !== (c.bucketSeconds !== undefined)) errors.push(`${c.alias}: only scalar trend/correlation requires a sampling interval.`);
    const sources = c.inputSlots.map(slot => inputs.find(i => i.slot === slot));
    if (sources.some(i => !i)) { errors.push(`${c.alias}: choose existing base metric inputs.`); continue; }
    const dimensions = sources.map(i => JSON.stringify(i!.labelMappings.map(m => m.outputDimensionId).sort()));
    if (dimensions.some(d => d !== dimensions[0])) errors.push(`${c.alias}: analysis sources must map the same result dimensions.`);
    if (op.kind === "set" && sources.some(i => i!.aggregation !== "approx_distinct")) errors.push(`${c.alias}: set comparison requires string distinct inputs.`);
    if ((op.kind === "trend" || op.kind === "correlation") && sources.some(i => i!.aggregation === "approx_distinct")) errors.push(`${c.alias}: trend and correlation require numeric inputs.`);
    if (op.kind === "slo" && sources.some(i => !["count", "sum"].includes(i!.aggregation))) errors.push(`${c.alias}: SLO requires count or sum inputs.`);
  }
  if (calculations.some(scalarCalculation) && calculations.some(c => c.operation.kind === "trend" && c.operation.output === "line")) errors.push("Whole-range analyses cannot be combined with trend lines.");
  return errors;
}

/** Include source dependencies when checking whether the output uses every input. */
export function usedCalculationSlots(formula: DerivedFormulaNode, calculations: readonly DerivedCalculation[]): Set<number> {
  const used = new Set(formulaSlots(formula));
  for (const c of calculations) if (used.has(c.slot)) for (const slot of c.inputSlots) used.add(slot);
  return used;
}

export function calculationMetadata(calculations: readonly DerivedCalculation[] = []) {
  if (!calculations.length) return {};
  const timeMode = calculations.some(scalarCalculation) ? "range" as const
    : calculations.some(c => c.operation.kind === "trend") ? "series" as const : undefined;
  const notices = [...new Set(calculations.map(c => c.operation.kind === "set"
    ? "Approximate set cardinality. Sources must use the same entity identifiers; small intersections can have large relative error."
    : c.operation.kind === "trend" ? "Linear fit over unsampled bucket aggregates; extrapolation is a trend estimate."
    : c.operation.kind === "correlation" ? "Pearson correlation over paired, unsampled buckets; correlation does not establish causation." : "").filter(Boolean))];
  return { analysis: { ...(timeMode ? { timeMode } : {}), notices } };
}

/** JSONB reorders object keys; version comparisons use an ordered representation. */
export function calculationSignature(calculations: readonly DerivedCalculation[] = []) {
  return [...calculations].sort((a, b) => a.slot - b.slot).map(c => {
    const op = c.operation;
    return [c.slot, c.alias, c.inputSlots, c.bucketSeconds ?? null, op.kind,
      op.kind === "correlation" ? null : op.output,
      op.kind === "set" ? op.identityDomain ?? null : op.kind === "slo" ? op.objective : op.kind === "trend" ? op.threshold ?? null : null];
  });
}
