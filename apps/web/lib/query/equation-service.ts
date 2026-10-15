import "server-only";
import { currentTenantId } from "../db/client";
import type { ResolvedDerivedMetricVersion } from "../db/derived";
import { executeClickHouseQuery } from "../clickhouse/client";
import { minimumBucketSeconds } from "../derived/formula";
import { notFound, validationError } from "../errors/application-error";
import { executeDerivedQueryUsing } from "./derived-service";
import { resolveMetricVersions } from "./metadata";
import { chartEquationGroupingError, type ChartEquationRequest, type ChartEquationResponse } from "./equation-contract";

type Dependencies = { resolve: typeof resolveMetricVersions; execute: typeof executeClickHouseQuery };
// Internal unpersisted identity, as in draft preview; never emitted on the wire.
const UNPERSISTED = "00000000-0000-0000-0000-000000000000";

export async function executeChartEquationUsing(request: ChartEquationRequest, dependencies: Dependencies, tenantId: string): Promise<ChartEquationResponse> {
  const groupingError = chartEquationGroupingError(request.inputs);
  if (groupingError) throw validationError({ inputs: [groupingError] });
  const groupBy = request.inputs[0]!.groupBy;
  const dimensions = groupBy.map((name, index) => ({ id: `dimension_${index}`, name, driverSourceLabelName: name }));
  const inputs: ResolvedDerivedMetricVersion["inputs"] = [];
  for (const input of request.inputs) {
    // This resolver enforces namespace ownership and runs under tenant RLS.
    const versions = await dependencies.resolve(request.namespaceId, { definitionId: input.definitionId, version: input.version });
    const metric = versions[0];
    if (versions.length !== 1 || !metric || metric.definitionId.toLowerCase() !== input.definitionId.toLowerCase() || metric.version !== input.version.number) throw notFound("Equation input version");
    const alias = String.fromCharCode(65 + input.slot);
    if ((metric.valueType === "string") !== (input.aggregation.kind === "approx_distinct")) {
      throw validationError({ inputs: [`${alias}: the aggregate is incompatible with this metric's value type`] });
    }
    if (!Number.isSafeInteger(metric.granularitySeconds) || metric.granularitySeconds <= 0) {
      throw validationError({ inputs: [`${alias}: the selected metric has no usable stored granularity`] });
    }
    const labels = new Set(metric.labels.map(({ name }) => name));
    for (const label of [...input.groupBy, ...input.filters.map(({ label }) => label)]) {
      if (!labels.has(label)) throw validationError({ inputs: [`${alias}: ${label} is not declared by the selected metric version`] });
    }
    inputs.push({
      slot: input.slot, alias, offsetSeconds: input.offsetSeconds,
      sourceDefinitionId: metric.definitionId, sourceMetricVersionId: metric.sourceVersionId,
      sourceDefinitionName: null, sourceMetricVersion: metric.version,
      aggregation: input.aggregation.kind === "percentiles" ? "percentile" : input.aggregation.kind,
      percentileLevel: input.aggregation.kind === "percentiles" ? input.aggregation.values[0]! : null,
      filters: input.filters,
      labelMappings: dimensions.filter(({ name }) => input.groupBy.includes(name)).map(({ id, name }) => ({ outputDimensionId: id, sourceLabelName: name })),
      missingPolicy: "omit", valueType: metric.valueType,
      granularitySeconds: metric.granularitySeconds, sourceLabels: metric.labels,
    });
  }
  const version: ResolvedDerivedMetricVersion = {
    namespaceId: request.namespaceId, definitionId: UNPERSISTED, sourceVersionId: UNPERSISTED, version: 0,
    driverSlot: inputs[0]!.slot, inputs, outputDimensions: dimensions, formulaAst: request.formulaAst,
    outputUnit: null, minimumGranularitySeconds: minimumBucketSeconds(inputs.map((input) => input.granularitySeconds)),
    dependencyStatus: { status: "current", issues: [] },
  };
  const result = await executeDerivedQueryUsing({
    ...request, groupBy, definitionId: UNPERSISTED, version: { mode: "current" }, filters: [],
  }, { resolve: async () => version, execute: dependencies.execute }, tenantId);
  return {
    apiVersion: "v1", source: { kind: "inline_equation", namespaceId: request.namespaceId },
    ...(request.timeMode === "range" ? {} : { bucketSeconds: request.bucketSeconds ?? version.minimumGranularitySeconds }),
    from: new Date(request.from).toISOString(), to: new Date(request.to).toISOString(), series: result.series,
  };
}

export function executeChartEquation(request: ChartEquationRequest): Promise<ChartEquationResponse> {
  return executeChartEquationUsing(request, { resolve: resolveMetricVersions, execute: executeClickHouseQuery }, currentTenantId());
}
