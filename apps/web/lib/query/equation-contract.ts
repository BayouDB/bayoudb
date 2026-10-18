import type { DerivedFormulaNode } from "../db/metadata-types";
import type { SampledPoint, SamplingMetadata } from "./sampling";
import { walkFormula } from "../derived/formula";
import { MAX_LABEL_FILTERS, parseQueryRequest, QueryValidationError, type Aggregation, type LabelFilter, type MetricQuerySource, type QueryRequest } from "./contract";

export const MAX_CHART_INPUTS = 4;
export type ChartEquationInput = Omit<MetricQuerySource, "kind" | "version" | "aggregation"> & {
  offsetSeconds?: number;
  aggregation: Exclude<Aggregation, { kind: "top_values" }>;
  slot: number;
  version: { mode: "number"; number: number };
  filters: LabelFilter[];
  groupBy: string[];
};
export type ChartEquationRequest = Omit<QueryRequest, "source" | "filters" | "groupBy"> & {
  inputs: ChartEquationInput[];
  formulaAst: DerivedFormulaNode;
};
export type ChartEquationResponse = {
  apiVersion: "v1";
  source: { kind: "inline_equation"; namespaceId: string };
  from: string;
  to: string;
  bucketSeconds?: number;
  series: { labels: Record<string, string>; points: SampledPoint[]; sampling?: SamplingMetadata }[];
};

export function parseChartEquationRequest(value: unknown): ChartEquationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new QueryValidationError({ body: ["must be an object"] });
  const body = value as Record<string, unknown>;
  if (body.source !== undefined || body.filters !== undefined) throw new QueryValidationError({ inputs: ["choose metrics and filters on each input"] });
  const allowed = new Set(["namespaceId", "from", "to", "timeMode", "bucketSeconds", "seriesLimit", "pointLimit", "excludeInProgress", "offsetSeconds", "inputs", "formulaAst", "downsample", "ranking"]);
  if (Object.keys(body).some((key) => !allowed.has(key))) throw new QueryValidationError({ body: ["contains unsupported chart equation fields"] });
  if (!Array.isArray(body.inputs) || body.inputs.length < 1 || body.inputs.length > MAX_CHART_INPUTS) {
    throw new QueryValidationError({ inputs: ["choose one through four metric inputs"] });
  }
  let shared: QueryRequest | undefined;
  const slots = new Set<number>();
  const inputs = body.inputs.map((candidate): ChartEquationInput => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new QueryValidationError({ inputs: ["each input must be an object"] });
    const input = candidate as Record<string, unknown>;
    if (Object.keys(input).some((key) => !["slot", "definitionId", "version", "aggregation", "filters", "groupBy", "offsetSeconds"].includes(key))) {
      throw new QueryValidationError({ inputs: ["chart inputs support only slot, definitionId, version, aggregation, filters, groupBy, and offsetSeconds"] });
    }
    const slot = input.slot as number;
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_CHART_INPUTS || slots.has(slot)) {
      throw new QueryValidationError({ inputs: ["input slots must be unique numbers from 0 through 3"] });
    }
    slots.add(slot);
    if (!Array.isArray(input.groupBy)) throw new QueryValidationError({ inputs: ["choose groupBy explicitly for each input; [] means a total per bucket"] });
    const parsed = parseQueryRequest({ ...body, ranking: undefined, offsetSeconds: input.offsetSeconds, source: { kind: "metric", definitionId: input.definitionId, version: input.version, aggregation: input.aggregation }, filters: input.filters ?? [], groupBy: input.groupBy });
    if (parsed.source.kind !== "metric" || parsed.source.version.mode !== "number") {
      throw new QueryValidationError({ inputs: ["pin a specific metric version for every input"] });
    }
    if (parsed.source.aggregation.kind === "top_values") throw new QueryValidationError({ inputs: ["top_values is not a scalar equation input"] });
    if (parsed.source.aggregation.kind === "percentiles" && parsed.source.aggregation.values.length !== 1) {
      throw new QueryValidationError({ inputs: ["choose exactly one percentile per input"] });
    }
    shared = parsed;
    return { ...(parsed.offsetSeconds === undefined ? {} : { offsetSeconds: parsed.offsetSeconds }), slot, definitionId: parsed.source.definitionId, version: parsed.source.version, aggregation: parsed.source.aggregation, filters: parsed.filters, groupBy: parsed.groupBy };
  });
  const groupingError = chartEquationGroupingError(inputs);
  if (groupingError) throw new QueryValidationError({ inputs: [groupingError] });
  if (inputs.reduce((total, input) => total + input.filters.length, 0) > MAX_LABEL_FILTERS) throw new QueryValidationError({ inputs: [`use at most ${MAX_LABEL_FILTERS} filters across all inputs`] });
  const used = new Set<number>();
  try {
    walkFormula(body.formulaAst as DerivedFormulaNode, (node) => {
      if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error("invalid node");
      switch (node.kind) {
        case "input":
          if (!slots.has(node.slot)) throw new Error("formula refers to an input that is not configured");
          used.add(node.slot);
          break;
        case "constant":
          if (!Number.isFinite(node.value)) throw new Error("constants must be finite numbers");
          break;
        case "binary":
          if (!["+", "-", "*", "/"].includes(node.op)) throw new Error("unsupported formula operator");
          break;
        case "negate": break;
        default: throw new Error("unsupported formula node");
      }
    });
    if (used.size !== slots.size) throw new Error("use every input in the formula or remove unused inputs");
  } catch (error) {
    throw new QueryValidationError({ formulaAst: [error instanceof Error ? error.message : "invalid formula"] });
  }
  const top = parseQueryRequest({ ...body, source: { kind: "metric", definitionId: inputs[0]!.definitionId, aggregation: { kind: "sum" } } });
  const { namespaceId, from, to, timeMode, bucketSeconds, seriesLimit, pointLimit, excludeInProgress } = shared!;
  return { ...(top.ranking ? { ranking: top.ranking } : {}), ...(top.downsample ? { downsample: top.downsample } : {}), ...(top.offsetSeconds === undefined ? {} : { offsetSeconds: top.offsetSeconds }), namespaceId, from, to, timeMode, bucketSeconds, seriesLimit, pointLimit, excludeInProgress, inputs, formulaAst: body.formulaAst as DerivedFormulaNode };
}

/** Array order owns the output shape; stable slots only identify formula operands. */
export function chartEquationGroupingError(inputs: Pick<ChartEquationInput, "slot" | "groupBy">[]): string | undefined {
  const base = inputs[0];
  if (!base) return;
  for (const input of inputs) {
    if (!Array.isArray(input.groupBy)) return `${String.fromCharCode(65 + input.slot)}: choose Split by explicitly.`;
  }
  for (const input of inputs.slice(1)) {
    const extra = input.groupBy.find((label) => !base.groupBy.includes(label));
    if (extra) return `${String.fromCharCode(65 + input.slot)}: split label ${extra} must also be selected on ${String.fromCharCode(65 + base.slot)}, which defines the chart groups.`;
  }
}
