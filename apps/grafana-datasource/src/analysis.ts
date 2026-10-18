import { parseAnalysisRequest, type AnalysisRequest, type AnalysisResponse } from "../../web/lib/query/analysis-contract";
import { parseOffsetDuration } from "../../web/lib/query/offset";
import { bucketSeconds } from "./interval";
import { equationResponseToFrames } from "./equation";
import type { BayouQuery } from "./types";
import type { GrafanaFrame } from "./mapping";

export function buildAnalysisApiRequest(target: BayouQuery, from: Date, to: Date, excludeInProgress = false): AnalysisRequest {
  if (!target.namespaceId || !target.analysis) throw new Error("Choose a namespace and analysis inputs");
  return parseAnalysisRequest({ namespaceId: target.namespaceId, operation: target.analysis.operation,
    from: from.toISOString(), to: to.toISOString(), timeMode: target.timeMode ?? "series",
    ...(target.timeMode === "range" ? {} : { bucketSeconds: bucketSeconds(target.analysis.bucketSeconds) }),
    seriesLimit: 1000, pointLimit: 50_000, excludeInProgress,
    inputs: target.analysis.inputs.map((input, slot) => ({ slot, definitionId: input.definitionId,
      version: { mode: "number", number: input.version }, aggregation: input.aggregation,
      offsetSeconds: parseOffsetDuration(input.offsetSeconds), groupBy: input.groupBy,
      filters: input.filters.filter(filter => filter.label && filter.values.length) })) });
}

export function analysisResponseToFrames(response: AnalysisResponse, target: BayouQuery): GrafanaFrame[] {
  const operation = response.operation;
  const title = target.analysis?.name?.trim() || (operation.kind === "correlation" ? "Correlation" : `${operation.kind} ${operation.output.replaceAll("_", " ")}`);
  return equationResponseToFrames({ ...response, source: { kind: "inline_equation", namespaceId: response.source.namespaceId } },
    { ...target, timeMode: response.timeMode, offsetSeconds: undefined, equation: { expression: title, name: title, inputs: [] } }).map(frame => ({
      ...frame,
      fields: frame.fields.map(field => field.type === "number" ? { ...field, config: { ...field.config, ...(response.unit ? { unit: response.unit } : {}) } } : field),
      meta: { notices: response.notices.map(text => ({ severity: "info" as const, text })), custom: {} },
    }));
}
