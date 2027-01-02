import { MAX_ANALYSIS_LEGEND_LENGTH, MAX_FORMULA_LEGEND_LENGTH, TOP_VALUES_CATEGORY_LABEL } from "../../../grafana-datasource/src/alert-contract";
import { ResultBudget } from "../query/budget";
import { buildAnalysisApiRequest, analysisResponseToFrames } from "../../../grafana-datasource/src/analysis";
import { analysisOperationSchema, type AnalysisRequest, type AnalysisResponse } from "../query/analysis-contract";
import { z } from "zod";
import { buildApiRequest, buildDerivedApiRequest, isDerivedTarget, SCALAR_KINDS } from "../../../grafana-datasource/src/contract";
import { buildEquationApiRequest, equationResponseToFrames } from "../../../grafana-datasource/src/equation";
import { rankedFrames, responseToFrames, type GrafanaFrame } from "../../../grafana-datasource/src/mapping";
import type { BayouQuery } from "../../../grafana-datasource/src/types";
import { validationError, ResourceLimitError } from "../errors/application-error";
import { canonicalUtcMilliseconds, parseQueryRequest, QueryValidationError, MAX_QUERY_POINTS, MAX_QUERY_SERIES, type QueryRequest } from "../query/contract";
import { parseChartEquationRequest, type ChartEquationRequest, type ChartEquationResponse } from "../query/equation-contract";
import type { QueryResponse } from "../query/types";

// Validate the editor shape before invoking builders. The ordinary Query API
// parsers then enforce semantic bounds on every generated request.
const duration = z.union([z.number(), z.string()]).optional();
const filters = z.array(z.object({ label: z.string(), op: z.enum(["in", "not_in", "not_like"]), values: z.array(z.string()).max(50) })).max(20).optional();
const groupBy = z.array(z.string()).max(32).optional();
const ranking = z.object({ direction: z.enum(["top", "bottom"]), limit: z.number(), by: z.enum(["range", "peak", "latest"]), percentile: z.number().optional() }).optional();
const aggregation = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(SCALAR_KINDS) }),
  z.object({ kind: z.literal("percentiles"), values: z.array(z.number()).min(1).max(8) }),
]);
const querySchema = z.object({
  refId: z.string().min(1).max(128), namespaceId: z.string().uuid(), definitionId: z.string().optional(),
  sourceKind: z.enum(["metric", "derived_metric", "inline_equation", "analysis"]).optional(),
  version: z.discriminatedUnion("mode", [z.object({ mode: z.literal("current") }), z.object({ mode: z.literal("all") }), z.object({ mode: z.literal("number"), number: z.number().int().positive() })]).optional(),
  timeMode: z.enum(["series", "range"]).optional(), offsetSeconds: duration, bucketSeconds: duration,
  groupBy, filters, ranking,
  aggregations: z.array(z.intersection(z.union([aggregation, z.object({ kind: z.literal("top_values"), limit: z.number().int().min(1).max(20) })]), z.object({ groupBy, ranking }))).max(SCALAR_KINDS.length + 1).optional(),
  analysis: z.object({ operation: analysisOperationSchema, bucketSeconds: duration, name: z.string().max(MAX_ANALYSIS_LEGEND_LENGTH).optional(),
    inputs: z.array(z.object({ slot: z.number().int().min(0).max(1), definitionId: z.string().optional(), version: z.number().int().positive().optional(),
      aggregation, filters: filters.default([]), groupBy: groupBy.default([]), offsetSeconds: duration })).min(1).max(2),
  }).optional(),
  equation: z.object({ expression: z.string().max(4096), name: z.string().max(MAX_FORMULA_LEGEND_LENGTH).optional(), bucketSeconds: duration,
    inputs: z.array(z.object({ slot: z.number().int().min(0).max(3), definitionId: z.string().optional(), version: z.number().int().positive().optional(),
      aggregation, filters: filters.default([]), groupBy: groupBy.default([]), offsetSeconds: duration })).min(1).max(4),
  }).optional(),
});
const envelope = z.object({ query: z.record(z.string(), z.unknown()), from: z.string(), to: z.string(), excludeInProgress: z.boolean().optional() }).strict();
type Evaluation = { namespaceId: string; target: BayouQuery } & (
  | { kind: "metric"; requests: QueryRequest[] }
  | { kind: "equation"; request: ChartEquationRequest }
  | { kind: "analysis"; request: AnalysisRequest }
);

export function parseGrafanaQuery(input: unknown): Evaluation {
  const outer = envelope.safeParse(input);
  if (!outer.success) throw new QueryValidationError({ body: ["requires query, from, to, and optional excludeInProgress"] });
  // Mode switches retain the inactive draft. Only validate fields that execute.
  const raw = { ...outer.data.query };
  delete raw.sampling;
  if (raw.sourceKind === "analysis") {
    for (const key of ["definitionId", "version", "aggregations", "groupBy", "filters", "bucketSeconds", "equation", "ranking", "offsetSeconds"]) delete raw[key];
    if (raw.timeMode === "range" && raw.analysis && typeof raw.analysis === "object") raw.analysis = { ...raw.analysis, bucketSeconds: undefined };
  } else if (raw.sourceKind === "inline_equation") {
    delete raw.analysis;
    for (const key of ["definitionId", "version", "aggregations", "groupBy", "filters", "bucketSeconds"]) delete raw[key];
    if (raw.timeMode === "range" && raw.equation && typeof raw.equation === "object") raw.equation = { ...raw.equation, bucketSeconds: undefined };
  } else {
    delete raw.analysis;
    delete raw.equation;
    if (raw.timeMode === "range") delete raw.bucketSeconds;
    if (raw.sourceKind === "derived_metric") delete raw.aggregations;
    else { delete raw.groupBy; delete raw.ranking; }
  }
  const parsed = querySchema.safeParse(raw);
  if (!parsed.success) throw new QueryValidationError({ query: parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).slice(0, 4) });
  const target: BayouQuery = { ...parsed.data, sampling: "off" };
  const complete = (rows: BayouQuery["filters"]) => rows?.filter(filter => filter.label && filter.values.length);
  target.filters = complete(target.filters);
  if (target.analysis) target.analysis.inputs = target.analysis.inputs.map(input => ({ ...input, filters: complete(input.filters) ?? [] }));
  if (target.equation) target.equation.inputs = target.equation.inputs.map(input => ({ ...input, filters: complete(input.filters) ?? [] }));
  // No TemplateSrv exists in scheduled evaluation. Reject references rather
  // than broadening a filter or silently reading a different source.
  if (/\$\w+|\$\{[^}]+\}|\[\[[^\]]+\]\]/.test(JSON.stringify(target))) {
    throw new QueryValidationError({ query: ["Grafana alert queries require explicit values; dashboard variables are not supported"] });
  }
  try {
    const from = new Date(canonicalUtcMilliseconds(outer.data.from)), to = new Date(canonicalUtcMilliseconds(outer.data.to));
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) throw new Error("Invalid evaluation time range");
    const exclude = outer.data.excludeInProgress ?? false;
    if (target.sourceKind === "analysis") return { namespaceId: target.namespaceId!, target, kind: "analysis", request: buildAnalysisApiRequest(target, from, to, exclude) };
    if (target.sourceKind === "inline_equation") return { namespaceId: target.namespaceId!, target, kind: "equation",
      request: parseChartEquationRequest(buildEquationApiRequest(target, from, to, exclude)) };
    if (!isDerivedTarget(target) && !target.aggregations?.length) throw new Error("Choose at least one aggregation for an alert query");
    const requests = isDerivedTarget(target) ? [buildDerivedApiRequest(target, from, to, exclude)]
      : target.aggregations!.map(fn => buildApiRequest(target, fn, from, to, exclude));
    return { namespaceId: target.namespaceId!, target, kind: "metric", requests: requests.map(parseQueryRequest) };
  } catch (error) {
    if (error instanceof QueryValidationError) throw error;
    throw new QueryValidationError({ query: [error instanceof Error ? error.message : "Invalid Grafana query"] });
  }
}

export type GrafanaQueryDependencies = {
  execute: (request: QueryRequest) => Promise<QueryResponse>;
  executeEquation: (request: ChartEquationRequest) => Promise<ChartEquationResponse>;
  executeAnalysis: (request: AnalysisRequest) => Promise<AnalysisResponse>;
};
const reserved = ["bayou_function", "bayou_measurement", "bayou_version"];
export async function executeGrafanaQuery(evaluation: Evaluation, dependencies: GrafanaQueryDependencies, maximumBytes?: number): Promise<{ frames: GrafanaFrame[] }> {
  const { target } = evaluation;
  const frames: GrafanaFrame[] = [];
  const budget = new ResultBudget(maximumBytes);
  budget.json({ frames: [] });
  let points = 0;
  const append = (batch: GrafanaFrame[], index: number, version?: number, identity?: string) => {
    for (const frame of batch) {
      for (const field of frame.fields.filter(field => field.type === "number")) {
        if (reserved.some(key => Object.hasOwn(field.labels ?? {}, key))) throw validationError({ labels: ["Metric labels must not use reserved Grafana alert names: " + reserved.join(", ")] });
        field.labels = { ...field.labels, bayou_function: String(index), bayou_measurement: identity ?? field.name,
          ...(version !== undefined ? { bayou_version: String(version) } : {}) };
      }
      points += frame.length;
      if (frames.length >= MAX_QUERY_SERIES || points > MAX_QUERY_POINTS) throw new ResourceLimitError({ query: ["Combined alert result exceeds 1,000 series or 50,000 points"] });
      if (frames.length) budget.charge(1);
      budget.json(frame);
      frames.push(frame);
    }
  };
  if (evaluation.kind === "analysis") {
    append(analysisResponseToFrames(await dependencies.executeAnalysis(evaluation.request), target), 0);
  } else if (evaluation.kind === "equation") {
    append(rankedFrames(equationResponseToFrames(await dependencies.executeEquation(evaluation.request), target), evaluation.request.ranking), 0);
  } else {
    // Sequential bounded fan-out avoids multiplying the query memory budget.
    for (const [index, request] of evaluation.requests.entries()) {
      if (request.source.kind === "metric" && request.source.aggregation.kind === "top_values" && request.groupBy.includes(TOP_VALUES_CATEGORY_LABEL)) {
        throw validationError({ labels: [`top_values reserves ${TOP_VALUES_CATEGORY_LABEL} for the category label`] });
      }
      const response = await dependencies.execute(request);
      for (const series of response.series) {
        const batch = responseToFrames({ ...response, series: [series] }, target.refId, target.timeMode, request.offsetSeconds);
        const identity = series.measurement.kind === "percentile" ? "percentile:" + String(series.measurement.level) : undefined;
        append(rankedFrames(batch, request.ranking), index, series.version, identity);
      }
    }
  }
  return { frames };
}
