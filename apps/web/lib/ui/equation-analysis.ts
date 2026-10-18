import type { DerivedMetricDraft } from "../derived/draft";
import { parseAnalysisRequest, type AnalysisOperation } from "../query/analysis-contract";
import { QueryValidationError } from "../query/contract";
import type { SourceCatalog, DerivedPreviewQueryState } from "./derived-authoring-model";

export function analysisGroupLabels(draft: DerivedMetricDraft, catalog: SourceCatalog, slots: number[]) {
  const sources = slots.map((slot) => catalog.find((source) => source.sourceMetricVersionId === draft.inputs.find((input) => input.slot === slot)?.sourceMetricVersionId));
  return sources[0]?.labels.filter((label) => sources.every((source) => source?.labels.includes(label))) ?? [];
}

export function buildConsoleAnalysis(draft: DerivedMetricDraft, catalog: SourceCatalog, query: DerivedPreviewQueryState,
  operation: AnalysisOperation, slots: number[], groupBy: string[], timeMode: "series" | "range") {
  if (!Number.isFinite(Date.parse(query.fromLocal)) || !Number.isFinite(Date.parse(query.toLocal))) throw new Error("Choose valid start and end times for the analysis.");
  const labels = analysisGroupLabels(draft, catalog, slots);
  if (groupBy.some((label) => !labels.includes(label))) throw new Error("Remove grouping labels that are not present on every selected input.");
  const inputs = slots.map((selected, slot) => {
    const input = draft.inputs.find((candidate) => candidate.slot === selected);
    const source = catalog.find((candidate) => candidate.sourceMetricVersionId === input?.sourceMetricVersionId);
    if (!input || !source) throw new Error(`Choose ${slot === 0 ? "input A" : "input B"} from the pinned metrics.`);
    if (source.namespaceId !== draft.namespaceId) throw new Error("Analysis inputs must belong to this namespace.");
    if ((operation.kind === "trend" || operation.kind === "correlation") && source.valueType !== "numeric") throw new Error("Trend and correlation require numeric metric inputs.");
    if (operation.kind === "set" && source.valueType !== "string") throw new Error("Set comparison requires string metrics that extract the same identity domain.");
    if ((input.offsetSeconds ?? 0) % source.granularitySeconds !== 0) throw new Error(`${input.alias}: offset must be a multiple of ${source.granularitySeconds}s.`);
    if (timeMode !== "range" && Number(query.bucketSeconds) % source.granularitySeconds !== 0) throw new Error(`Bucket must be a multiple of ${source.granularitySeconds}s for ${input.alias}.`);
    return { slot, definitionId: input.sourceDefinitionId, version: { mode: "number", number: source.version },
      aggregation: input.aggregation === "percentile" ? { kind: "percentiles", values: [input.percentileLevel] } : { kind: input.aggregation },
      filters: input.filters, groupBy, offsetSeconds: input.offsetSeconds };
  });
  try {
    return parseAnalysisRequest({ namespaceId: draft.namespaceId, from: new Date(query.fromLocal).toISOString(), to: new Date(query.toLocal).toISOString(),
      timeMode, ...(timeMode === "series" ? { bucketSeconds: Number(query.bucketSeconds) } : {}), operation, inputs,
      seriesLimit: 100, pointLimit: 5000, excludeInProgress: false });
  } catch (error) {
    if (error instanceof QueryValidationError) throw new Error(Object.values(error.fields).flat().join(" "));
    throw error;
  }
}
