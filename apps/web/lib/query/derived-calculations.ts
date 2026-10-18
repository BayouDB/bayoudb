import type { ResolvedDerivedMetricVersion } from "../db/derived";
import type { DerivedCalculation } from "../db/metadata-types";
import { scalarCalculation, calculationErrors } from "../derived/calculations";
import { validationError } from "../errors/application-error";
import { buildAnalysisCore } from "./analysis-sql";
import type { AnalysisRequest } from "./analysis-contract";
import type { DerivedQueryExecutionRequest } from "./derived-sql";
import { validateOffset } from "./offset";

export function buildDerivedCalculation(version: ResolvedDerivedMetricVersion, request: DerivedQueryExecutionRequest,
  calculation: DerivedCalculation, tenantId: string, bucketSeconds: number | undefined) {
  const errors = calculationErrors(version.inputs, version.calculations ?? []);
  if (errors.length) throw validationError({ calculations: errors });
  if (request.downsample || request.ranking) throw validationError({ calculations: ["Analysis equations do not support sampling or ranking. Turn these off."] });
  const scalar = scalarCalculation(calculation);
  if (scalar && request.timeMode !== "range") throw validationError({ timeMode: [`${calculation.alias} produces a whole-range value; choose Whole range.`] });
  if (calculation.operation.kind === "trend" && calculation.operation.output === "line" && request.timeMode === "range") throw validationError({ timeMode: ["Trend lines require time series."] });
  const sources = calculation.inputSlots.map(slot => version.inputs.find(i => i.slot === slot)!);
  if (sources.some(input => input.sourceMetricVersion === null)) throw validationError({ calculations: ["Analysis sources must resolve to a pinned metric version."] });
  const dimensions = version.outputDimensions.filter(d => request.groupBy.includes(d.name) && sources[0]!.labelMappings.some(m => m.outputDimensionId === d.id));
  const width = scalar ? calculation.bucketSeconds! : bucketSeconds ?? sources[0]!.granularitySeconds;
  const inputs = sources.map((input, slot) => {
    const offsetSeconds = (request.offsetSeconds ?? 0) + (input.offsetSeconds ?? 0);
    validateOffset(offsetSeconds, input.granularitySeconds, request.from);
    if ((scalar || request.timeMode !== "range") && width % input.granularitySeconds !== 0) throw validationError({ calculations: ["Analysis interval must be a multiple of every source resolution."] });
    const filters = [...input.filters];
    for (const filter of request.filters) {
      const dimension = version.outputDimensions.find(d => d.name === filter.label)!;
      const mapping = input.labelMappings.find(m => m.outputDimensionId === dimension.id);
      if (mapping) filters.push({ ...filter, label: mapping.sourceLabelName });
    }
    return { slot, definitionId: input.sourceDefinitionId, version: { mode: "number" as const, number: input.sourceMetricVersion! },
      aggregation: input.aggregation === "percentile" ? { kind: "percentiles" as const, values: [input.percentileLevel!] } : { kind: input.aggregation },
      groupBy: dimensions.map(d => input.labelMappings.find(m => m.outputDimensionId === d.id)!.sourceLabelName), filters, offsetSeconds };
  });
  const analysis: AnalysisRequest = { namespaceId: request.namespaceId, from: request.from, to: request.to,
    timeMode: scalar ? "series" : request.timeMode ?? "series", bucketSeconds: width,
    seriesLimit: request.seriesLimit, pointLimit: request.pointLimit, excludeInProgress: request.excludeInProgress,
    operation: calculation.operation, inputs };
  const metrics = sources.map(input => ({ definitionId: input.sourceDefinitionId, sourceVersionId: input.sourceMetricVersionId,
    version: input.sourceMetricVersion!, valueType: input.valueType, granularitySeconds: input.granularitySeconds, labels: input.sourceLabels }));
  const core = buildAnalysisCore(analysis, metrics, tenantId, width, dimensions.map(d => d.name));
  const prefix = `calculation_${calculation.slot}_`;
  let sql = core.sql;
  for (const name of Object.keys(core.parameters)) sql = sql.replaceAll(`{${name}:`, `{${prefix}${name}:`);
  return { sql, dimensions, parameters: Object.fromEntries(Object.entries(core.parameters).map(([key, value]) => [prefix + key, value])), physicalScans: sources.length };
}
