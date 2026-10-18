import { z } from "zod";
import { MAX_LABEL_FILTERS, parseQueryRequest, QueryValidationError, type Aggregation, type QueryRequest } from "./contract";
import type { ChartEquationInput } from "./equation-contract";
import type { SampledPoint } from "./sampling";

export const analysisOperationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("trend"), output: z.enum(["slope", "line", "time_to_threshold"]), threshold: z.number().finite().optional() }).strict(),
  z.object({ kind: z.literal("correlation") }).strict(),
  z.object({ kind: z.literal("slo"), output: z.enum(["compliance", "burn_rate", "budget_remaining"]), objective: z.number().gt(0).lt(1) }).strict(),
  z.object({ kind: z.literal("set"), output: z.enum(["union", "intersection", "difference", "jaccard", "intersection_ratio"]), identityDomain: z.string().trim().max(128, "Identity alias must be 128 characters or fewer.").optional() }).strict(),
]);
export type AnalysisOperation = z.infer<typeof analysisOperationSchema>;
export type AnalysisInput = ChartEquationInput;
export type AnalysisRequest = Omit<QueryRequest, "source" | "filters" | "groupBy" | "downsample" | "ranking" | "offsetSeconds"> & {
  inputs: AnalysisInput[];
  operation: AnalysisOperation;
};
export type AnalysisResponse = {
  apiVersion: "v1";
  source: { kind: "analysis"; namespaceId: string };
  operation: AnalysisOperation;
  timeMode: "series" | "range";
  from: string;
  to: string;
  bucketSeconds?: number;
  unit?: string;
  notices: string[];
  series: { labels: Record<string, string>; points: SampledPoint[] }[];
};

export function parseAnalysisRequest(value: unknown): AnalysisRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new QueryValidationError({ body: ["must be an object"] });
  const body = value as Record<string, unknown>;
  const allowed = ["namespaceId", "from", "to", "timeMode", "bucketSeconds", "seriesLimit", "pointLimit", "excludeInProgress", "inputs", "operation"];
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new QueryValidationError({ body: ["contains unsupported analysis fields"] });
  const parsedOperation = analysisOperationSchema.safeParse(body.operation);
  if (!parsedOperation.success) throw new QueryValidationError({ operation: parsedOperation.error.issues.map(issue => issue.message) });
  const operation = parsedOperation.data;
  if (operation.kind === "trend" && operation.output === "time_to_threshold" && operation.threshold === undefined) throw new QueryValidationError({ operation: ["time to threshold requires a finite threshold"] });
  if (operation.kind === "trend" && operation.output !== "time_to_threshold" && operation.threshold !== undefined) throw new QueryValidationError({ operation: ["threshold is only used by time to threshold"] });
  const expected = operation.kind === "trend" ? 1 : 2;
  if (!Array.isArray(body.inputs) || body.inputs.length !== expected) throw new QueryValidationError({ inputs: [`choose exactly ${expected} input(s)`] });
  if ((operation.kind === "trend" || operation.kind === "correlation") && body.timeMode === "range") throw new QueryValidationError({ timeMode: ["trend and correlation require bucketed inputs; their output shape is chosen by the operation"] });
  let shared: QueryRequest | undefined;
  const inputs = body.inputs.map((candidate, slot): AnalysisInput => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new QueryValidationError({ inputs: ["each input must be an object"] });
    const input = candidate as Record<string, unknown>;
    if (Object.keys(input).some(key => !["slot", "definitionId", "version", "aggregation", "filters", "groupBy", "offsetSeconds"].includes(key)) || input.slot !== slot) throw new QueryValidationError({ inputs: ["inputs must use consecutive slots starting at zero"] });
    if (!Array.isArray(input.groupBy)) throw new QueryValidationError({ inputs: ["choose grouping explicitly on every input"] });
    const request = parseQueryRequest({ ...body, offsetSeconds: input.offsetSeconds, source: { kind: "metric", definitionId: input.definitionId, version: input.version, aggregation: input.aggregation }, filters: input.filters ?? [], groupBy: input.groupBy });
    if (request.source.kind !== "metric" || request.source.version.mode !== "number") throw new QueryValidationError({ inputs: ["pin a specific metric version"] });
    const aggregation = request.source.aggregation;
    if (aggregation.kind === "top_values" || (aggregation.kind === "percentiles" && aggregation.values.length !== 1)) throw new QueryValidationError({ inputs: ["choose a scalar aggregate or one percentile"] });
    if (operation.kind === "set" && aggregation.kind !== "approx_distinct") throw new QueryValidationError({ inputs: ["set inputs must use approx_distinct"] });
    if (operation.kind === "slo" && !["count", "sum"].includes(aggregation.kind)) throw new QueryValidationError({ inputs: ["SLO inputs must use count or sum: A is good observations, B is total observations"] });
    shared = request;
    return { slot, definitionId: request.source.definitionId, version: request.source.version, aggregation: aggregation as Exclude<Aggregation, { kind: "top_values" }>, filters: request.filters, groupBy: request.groupBy, ...(request.offsetSeconds === undefined ? {} : { offsetSeconds: request.offsetSeconds }) };
  });
  const names = (input: AnalysisInput) => JSON.stringify([...input.groupBy].sort());
  if (inputs.some(input => names(input) !== names(inputs[0]!))) throw new QueryValidationError({ inputs: ["all analysis inputs must select the same grouping names"] });
  if (inputs.reduce((sum, input) => sum + input.filters.length, 0) > MAX_LABEL_FILTERS) throw new QueryValidationError({ inputs: ["use at most 20 filters across all inputs"] });
  const { namespaceId, from, to, timeMode, bucketSeconds, seriesLimit, pointLimit, excludeInProgress } = shared!;
  return { namespaceId, from, to, timeMode, bucketSeconds, seriesLimit, pointLimit, excludeInProgress, inputs, operation };
}
