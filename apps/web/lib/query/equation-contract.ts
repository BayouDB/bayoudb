import type { DerivedFormulaNode } from "../db/metadata-types";
import { walkFormula } from "../derived/formula";
import { MAX_LABEL_FILTERS, parseQueryRequest, QueryValidationError, type LabelFilter, type MetricQuerySource, type QueryRequest } from "./contract";

export const MAX_CHART_INPUTS = 4;
export type ChartEquationInput = Omit<MetricQuerySource, "kind" | "version"> & {
  slot: number;
  version: { mode: "number"; number: number };
  filters: LabelFilter[];
};
export type ChartEquationRequest = Omit<QueryRequest, "source" | "filters"> & {
  inputs: ChartEquationInput[];
  formulaAst: DerivedFormulaNode;
};
export type ChartEquationResponse = {
  apiVersion: "v1";
  source: { kind: "inline_equation"; namespaceId: string };
  from: string;
  to: string;
  bucketSeconds: number;
  series: { labels: Record<string, string>; points: { bucket: string; value: number }[] }[];
};

export function parseChartEquationRequest(value: unknown): ChartEquationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new QueryValidationError({ body: ["must be an object"] });
  const body = value as Record<string, unknown>;
  if (body.source !== undefined || body.filters !== undefined) throw new QueryValidationError({ inputs: ["choose metrics and filters on each input"] });
  const allowed = new Set(["namespaceId", "from", "to", "bucketSeconds", "groupBy", "seriesLimit", "pointLimit", "excludeInProgress", "inputs", "formulaAst"]);
  if (Object.keys(body).some((key) => !allowed.has(key))) throw new QueryValidationError({ body: ["contains unsupported chart equation fields"] });
  if (!Array.isArray(body.inputs) || body.inputs.length < 1 || body.inputs.length > MAX_CHART_INPUTS) {
    throw new QueryValidationError({ inputs: ["choose one through four metric inputs"] });
  }
  let shared: QueryRequest | undefined;
  const slots = new Set<number>();
  const inputs = body.inputs.map((candidate): ChartEquationInput => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new QueryValidationError({ inputs: ["each input must be an object"] });
    const input = candidate as Record<string, unknown>;
    if (Object.keys(input).some((key) => !["slot", "definitionId", "version", "aggregation", "filters"].includes(key))) {
      throw new QueryValidationError({ inputs: ["chart inputs support only slot, definitionId, version, aggregation, and filters"] });
    }
    const slot = input.slot as number;
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_CHART_INPUTS || slots.has(slot)) {
      throw new QueryValidationError({ inputs: ["input slots must be unique numbers from 0 through 3"] });
    }
    slots.add(slot);
    const parsed = parseQueryRequest({ ...body, source: { kind: "metric", definitionId: input.definitionId, version: input.version, aggregation: input.aggregation }, filters: input.filters ?? [] });
    if (parsed.source.kind !== "metric" || parsed.source.version.mode !== "number") {
      throw new QueryValidationError({ inputs: ["pin a specific metric version for every input"] });
    }
    if (parsed.source.aggregation.kind === "percentiles" && parsed.source.aggregation.values.length !== 1) {
      throw new QueryValidationError({ inputs: ["choose exactly one percentile per input"] });
    }
    shared = parsed;
    return { slot, definitionId: parsed.source.definitionId, version: parsed.source.version, aggregation: parsed.source.aggregation, filters: parsed.filters };
  });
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
  const { namespaceId, from, to, bucketSeconds, groupBy, seriesLimit, pointLimit, excludeInProgress } = shared!;
  return { namespaceId, from, to, bucketSeconds, groupBy, seriesLimit, pointLimit, excludeInProgress, inputs, formulaAst: body.formulaAst as DerivedFormulaNode };
}
