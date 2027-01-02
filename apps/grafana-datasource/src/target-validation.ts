import { minimumBucketSeconds } from "../../web/lib/derived/formula";
import { MAX_QUERY_VERSIONS, parseQueryRequest, QueryValidationError } from "../../web/lib/query/contract";
import { parseChartEquationRequest } from "../../web/lib/query/equation-contract";
import { parseOffsetDuration, validOffsetSeconds } from "../../web/lib/query/offset";
import { TOP_VALUES_CATEGORY_LABEL } from "./alert-contract";
import { buildAnalysisApiRequest } from "./analysis";
import { buildApiRequest, buildDerivedApiRequest, targetAggregations } from "./contract";
import { buildEquationApiRequest } from "./equation";
import { bucketSeconds, MAX_ROLLUP_SECONDS } from "./interval";
import { versionsAreCompatible } from "./metadata";
import type { BayouAggregation, BayouDerivedDefinitionMetadata, BayouDerivedVersionMetadata, BayouFilter, BayouMetricVersionMetadata, BayouQuery } from "./types";

export type DerivedShape = BayouDerivedDefinitionMetadata | BayouDerivedVersionMetadata;

type Field = "version" | "interval" | "offset" | "aggregate" | "group" | "filter" | "selector" | "request" | "sampling" | "ranking" | "time";
type Location = { field: Field; functionIndex?: number; inputIndex?: number };
type Detail = { label?: string; filterIndex?: number; granularity?: number; requiredTime?: "series" | "range"; aggregate?: BayouAggregation["kind"]; mixedHistory?: true };

export class TargetValidationError extends Error {
  constructor(message: string, readonly location: Location, readonly detail: Detail = {}) { super(message); }
}

export function queryValidationMessage(error: unknown): string {
  return error instanceof QueryValidationError ? Object.values(error.fields).flat().join("; ")
    : error instanceof Error ? error.message : "Validation failed";
}

function reject(location: Location, message: string, detail?: Detail): never {
  throw new TargetValidationError(message, location, detail);
}

function checked<T>(location: Location, action: () => T): T {
  try { return action(); }
  catch (error) { return reject(location, queryValidationMessage(error)); }
}

// Check request shape, not the panel's real execution range or budget.
const from = new Date("2026-01-01T00:00:00Z");
const to = new Date("2026-01-02T00:00:00Z");

function validateLabels(names: ReadonlySet<string>, group: string[], filters: BayouFilter[], at: Omit<Location, "field">, topValues = false) {
  for (const label of group) {
    if (topValues && label === TOP_VALUES_CATEGORY_LABEL) reject({ ...at, field: "group" }, `top_values reserves ${TOP_VALUES_CATEGORY_LABEL} for the category label`, { label });
    if (!names.has(label)) reject({ ...at, field: "group" }, `${JSON.stringify(label)} is not a grouping label on the selected version`, { label });
  }
  for (const [filterIndex, { label, values }] of filters.entries()) if (label && values.length && !names.has(label)) {
    reject({ ...at, field: "filter" }, `${JSON.stringify(label)} is not a filter label on the selected version`, { label, filterIndex });
  }
}

const usableGranularity = (width: number) => Number.isSafeInteger(width) && width > 0;

function validateGranularities(granularities: number[], at: Omit<Location, "field"> = {}) {
  if (!granularities.every(usableGranularity)) reject({ ...at, field: "version" }, "Selected version has no usable stored granularity");
}

function validateWidth(width: number | undefined, granularities: number[]) {
  if (width === undefined) return;
  if (!Number.isSafeInteger(width) || width > MAX_ROLLUP_SECONDS) reject({ field: "interval" }, "Selected versions cannot share a bucket within 31 days");
  const wrong = granularities.find(granularity => width < granularity || width % granularity !== 0);
  if (wrong !== undefined) reject({ field: "interval" }, `Bucket must be a multiple of stored granularity ${wrong}s`, { granularity: wrong });
}

function validateOffset(offset: number | undefined, granularities: number[], at: Omit<Location, "field"> = {}) {
  if (offset === undefined) return;
  const valid = validOffsetSeconds(offset);
  const wrong = valid ? granularities.find(granularity => offset % granularity !== 0) : undefined;
  if (!valid || wrong !== undefined) reject({ ...at, field: "offset" },
    "Offset must be within 366 days and a multiple of each input's stored granularity", { granularity: wrong });
}

function validateAggregate(fn: BayouAggregation, valueType: BayouMetricVersionMetadata["valueType"], at: Omit<Location, "field">, formula = false) {
  if (valueType === "string" ? !(formula ? ["approx_distinct"] : ["approx_distinct", "count", "top_values"]).includes(fn.kind) : ["approx_distinct", "top_values"].includes(fn.kind)) {
    reject({ ...at, field: "aggregate" }, `${fn.kind} is incompatible with a ${valueType} metric in this query`, { aggregate: fn.kind });
  }
}

export function validateMetricVersions(versions: BayouMetricVersionMetadata[]) {
  if (!versions.length) reject({ field: "version" }, "Selected metric version is unavailable");
  if (versions.length > MAX_QUERY_VERSIONS) reject({ field: "version" }, `Select at most ${MAX_QUERY_VERSIONS} metric versions`);
  if (!versionsAreCompatible(versions)) reject({ field: "version" }, "Selected versions have incompatible value types or label declarations");
}

/** Validate active fields after version selection and interpolation. */
export function validateMetricTarget(target: BayouQuery, versions: BayouMetricVersionMetadata[]) {
  const granularities = versions.map(version => version.granularitySeconds);
  validateGranularities(granularities);
  if (target.timeMode !== "range") {
    const width = checked({ field: "interval" }, () => bucketSeconds(target.bucketSeconds));
    if (width === undefined && new Set(granularities).size > 1) reject({ field: "interval" }, "Choose an explicit interval for history with different stored granularities", { mixedHistory: true });
    validateWidth(width, granularities);
  }
  validateOffset(checked({ field: "offset" }, () => parseOffsetDuration(target.offsetSeconds)), granularities);
  const names = new Set(versions[0]!.labels.map(label => label.name));
  // An empty selection can clear the panel but emits no requests.
  for (const [functionIndex, fn] of targetAggregations(target).entries()) {
    validateAggregate(fn, versions[0]!.valueType, { functionIndex });
    validateLabels(names, fn.groupBy ?? [], target.filters ?? [], { functionIndex }, fn.kind === "top_values");
    checked({ field: "request", functionIndex }, () => parseQueryRequest(buildApiRequest(target, fn, from, to, false, 1000)));
  }
}

export function unavailableDependency(shape: DerivedShape | undefined): string | undefined {
  const unavailable = shape?.dependencyIssues.find(issue => issue.issue === "unavailable");
  if (unavailable) return `Input ${unavailable.alias} cannot be queried: its pinned source is unavailable${unavailable.unavailableReason ? ` (${unavailable.unavailableReason})` : ""}`;
}

export function validateDerivedTarget(target: BayouQuery, shape: DerivedShape) {
  const unavailable = unavailableDependency(shape);
  if (unavailable) reject({ field: "version" }, unavailable);
  validateLabels(new Set(shape.dimensions.map(item => item.name)), target.groupBy ?? [], target.filters ?? [], {});
  const request = checked({ field: "request" }, () => parseQueryRequest(buildDerivedApiRequest(target, from, to, false, 1000)));
  const range = request.timeMode === "range";
  const granularities = [shape.minimumGranularitySeconds];
  if (!range || request.offsetSeconds) validateGranularities(granularities);
  // An additional whole-query shift must align with the common stored granularity.
  if (request.offsetSeconds) validateOffset(request.offsetSeconds, granularities);
  if (!range) validateWidth(request.bucketSeconds ?? shape.minimumGranularitySeconds, granularities);
  if (shape.analysis) {
    const requiredTime = shape.analysis.timeMode !== request.timeMode ? shape.analysis.timeMode : undefined;
    if (request.downsample || request.ranking) reject({ field: request.downsample ? "sampling" : "ranking" },
      "Saved analysis requires sampling and ranking to be off", { requiredTime });
    if (requiredTime) reject({ field: "time" }, `This saved analysis requires ${requiredTime === "range" ? "range" : "a series interval"}`, { requiredTime });
  }
}

export function chartGranularity(versions: readonly (BayouMetricVersionMetadata | undefined)[]): number | undefined {
  if (versions.length && versions.every(version => version && usableGranularity(version.granularitySeconds))) {
    return minimumBucketSeconds(versions.map(version => version!.granularitySeconds));
  }
}

export function validateChartTarget(target: BayouQuery, versions: readonly (BayouMetricVersionMetadata | undefined)[]) {
  const analysis = target.sourceKind === "analysis" ? target.analysis : undefined;
  const chart = target.sourceKind === "analysis" ? analysis : target.equation;
  for (const [inputIndex, input] of (chart?.inputs ?? []).entries()) {
    const version = versions[inputIndex];
    if (input.definitionId && !version) reject({ field: "version", inputIndex }, "Selected input version is unavailable");
    if (!version) continue; // The request contract reports incomplete input rows.
    validateGranularities([version.granularitySeconds], { inputIndex });
  }
  const globalOffset = target.sourceKind === "analysis" ? undefined : checked({ field: "offset" }, () => parseOffsetDuration(target.offsetSeconds));
  for (const [inputIndex, input] of (chart?.inputs ?? []).entries()) {
    const version = versions[inputIndex];
    if (!version) continue;
    validateAggregate(input.aggregation, version.valueType, { inputIndex }, target.sourceKind === "inline_equation");
    const operation = analysis?.operation.kind;
    if ((operation === "set" && version.valueType !== "string") ||
        ((operation === "trend" || operation === "correlation") && version.valueType !== "numeric")) {
      reject({ field: "selector", inputIndex }, `Metric value type is incompatible with ${operation}`);
    }
    validateLabels(new Set(version.labels.map(label => label.name)), input.groupBy, input.filters, { inputIndex });
    const inputOffset = checked({ field: "offset", inputIndex }, () => parseOffsetDuration(input.offsetSeconds));
    validateOffset(inputOffset === undefined && globalOffset === undefined ? undefined : (inputOffset ?? 0) + (globalOffset ?? 0), [version.granularitySeconds], { inputIndex });
  }
  if (target.timeMode !== "range" && chart) {
    const width = checked({ field: "interval" }, () => bucketSeconds(chart.bucketSeconds)) ?? chartGranularity(versions);
    validateWidth(width, versions.flatMap(version => version ? [version.granularitySeconds] : []));
  }
  checked({ field: "request" }, () => target.sourceKind === "analysis" ? buildAnalysisApiRequest(target, from, to)
    : parseChartEquationRequest(buildEquationApiRequest(target, from, to, false, 1000)));
}
