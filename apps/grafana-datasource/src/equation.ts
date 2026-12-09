import { parseOffsetDuration, formatOffset } from "../../web/lib/query/offset";
import { compileFormulaExpression } from "../../web/lib/derived/expression";
import { minimumBucketSeconds } from "../../web/lib/derived/formula";
import { MAX_CHART_INPUTS, chartEquationGroupingError, type ChartEquationRequest, type ChartEquationResponse } from "../../web/lib/query/equation-contract";
import type { BayouChartEquation, BayouDefinitionMetadata, BayouEquationInput, BayouQuery } from "./types";
import type { GrafanaFrame } from "./mapping";
import { samplingFrameMeta } from "./mapping";
import { chartSampling, chartRanking } from "./contract";
import { bucketSeconds } from "./interval";

export type { ChartEquationResponse };
export const inputLetter = (slot: number): string => String.fromCharCode(65 + slot);

export function compileChartEquation(equation: BayouChartEquation) {
  const slots = equation.inputs.map(({ slot }) => slot);
  if (new Set(slots).size !== slots.length || slots.some(slot => !Number.isInteger(slot) || slot < 0 || slot >= MAX_CHART_INPUTS)) {
    return { error: "Formula inputs must use distinct slots A through D." };
  }
  const compiled = compileFormulaExpression(equation.expression.toLowerCase(), equation.inputs.map(({ slot }) => ({ slot, alias: inputLetter(slot).toLowerCase() })));
  if (!compiled.ok) return { error: compiled.message };
  const unused = equation.inputs.filter(({ slot }) => !compiled.usedSlots.includes(slot));
  if (unused.length) return { error: `Use ${unused.map(({ slot }) => inputLetter(slot)).join(", ")} in the formula or remove the unused input.` };
  const incomplete = equation.inputs.find((input) => !input.definitionId || !input.version);
  if (incomplete) return { error: `Choose a metric for ${inputLetter(incomplete.slot)}.` };
  if (!equation.inputs.length || equation.inputs.length > MAX_CHART_INPUTS) return { error: "Choose one through four inputs." };
  const groupingError = chartEquationGroupingError(equation.inputs);
  if (groupingError) return { error: groupingError };
  return { ast: compiled.ast };
}

export function equationInputMetadata(input: BayouEquationInput, definitions: BayouDefinitionMetadata[]) {
  const definition = definitions.find((item) => item.kind === "metric" && item.definitionId === input.definitionId);
  return definition?.kind === "metric" ? definition.versions.find((version) => version.version === input.version) : undefined;
}

export function equationShape(inputs: BayouEquationInput[], definitions: BayouDefinitionMetadata[]) {
  const versions = inputs.map((input) => equationInputMetadata(input, definitions));
  if (!versions.length || versions.some((version) => !version)) return { labels: [], minimum: 0 };
  return {
    labels: versions[0]!.labels.map(({ name }) => name),
    minimum: minimumBucketSeconds(versions.map((version) => version!.granularitySeconds)),
  };
}

export function buildEquationApiRequest(target: BayouQuery, from: Date, to: Date, excludeInProgress = false, maxDataPoints?: number): ChartEquationRequest {
  if (!target.namespaceId || !target.equation) throw new Error(`${target.refId}: choose a namespace and equation inputs`);
  const compiled = compileChartEquation(target.equation);
  if (!compiled.ast) throw new Error(`${target.refId}: ${compiled.error}`);
  return {
    ...chartSampling(target, maxDataPoints),
    ...chartRanking(target.ranking, target),
    namespaceId: target.namespaceId,
    ...(target.offsetSeconds === undefined ? {} : { offsetSeconds: parseOffsetDuration(target.offsetSeconds) }),
    inputs: target.equation.inputs.map((input) => ({
      slot: input.slot, definitionId: input.definitionId!, version: { mode: "number", number: input.version! },
      aggregation: input.aggregation,
      ...(input.offsetSeconds === undefined ? {} : { offsetSeconds: parseOffsetDuration(input.offsetSeconds) }),
      filters: input.filters.filter((filter) => filter.label && filter.values.length > 0),
      groupBy: input.groupBy,
    })),
    formulaAst: compiled.ast, from: from.toISOString(), to: to.toISOString(),
    timeMode: target.timeMode ?? "series",
    ...(target.timeMode === "range" ? {} : { bucketSeconds: bucketSeconds(target.equation.bucketSeconds) }),
    seriesLimit: 1000, pointLimit: 50_000, excludeInProgress,
  };
}

export function equationResponseToFrames(response: ChartEquationResponse, target: BayouQuery): GrafanaFrame[] {
  const offsets = target.equation?.inputs.filter((input) => parseOffsetDuration(input.offsetSeconds)).map((input) => `${inputLetter(input.slot)} ${formatOffset(parseOffsetDuration(input.offsetSeconds)!)} ago`).join(", ");
  const title = (target.equation?.name?.trim() || `${target.equation?.expression || "Equation"}${offsets ? ` (${offsets})` : ""}`) + (parseOffsetDuration(target.offsetSeconds) ? ` · ${formatOffset(parseOffsetDuration(target.offsetSeconds)!)} ago` : "");
  const range = target.timeMode === "range";
  const width = (response.bucketSeconds ?? NaN) * 1000;
  if (!range && (!Number.isFinite(width) || width <= 0)) throw new Error("BayouDB returned an invalid equation interval");
  return response.series.map((series) => {
    if (range && series.points.length !== 1) throw new Error("BayouDB returned an invalid range stat");
    const times: number[] = [];
    const values: Array<number | null> = [];
    for (const point of series.points) {
      const time = Date.parse(point.bucket);
      if (!Number.isFinite(time) || !Number.isFinite(point.value)) throw new Error("BayouDB returned a non-finite point");
      const previous = times.at(-1);
      // One null marker breaks a missing interval without expanding a sparse
      // month into millions of synthetic points. No arithmetic on input series.
      if (!range && previous !== undefined && (point.breakBefore || (!series.sampling && time - previous > width))) {
        times.push(series.sampling ? previous + (time - previous) / 2 : previous + width);
        values.push(null);
      }
      times.push(time);
      values.push(point.value);
    }
    const labels = Object.entries(series.labels).map(([key, value]) => `${key}=${value}`).join(", ");
    const name = labels ? `${title} ${labels}` : title;
    return {
      ...samplingFrameMeta(series.sampling),
      name, refId: target.refId, length: times.length,
      fields: [
        ...(range ? [] : [{ name: "Time", type: "time" as const, values: times, config: {} }]),
        { name: title, type: "number", values, labels: series.labels, config: { displayName: name } },
      ],
    };
  });
}
