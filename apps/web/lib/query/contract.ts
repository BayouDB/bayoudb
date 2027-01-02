import { validOffsetSeconds, OFFSET_ERROR } from "./offset";
import type { SeriesRanking } from "./ranking";
import type { Downsample } from "./sampling";
export const MAX_QUERY_RANGE_MS = 31 * 24 * 60 * 60 * 1000;
export const MAX_QUERY_SERIES = 1_000;
export const MAX_QUERY_POINTS = 50_000;
export const MAX_PERCENTILES = 8;
export const MAX_GROUP_BY_LABELS = 32;
export const MAX_LABEL_FILTERS = 20;
export const MAX_FILTER_VALUES = 50;

export const MAX_QUERY_VERSIONS = 64;
export const MAX_VERSION = 0x7fffffff; // PostgreSQL integer
export type VersionSelection = { mode: "current" } | { mode: "number"; number: number } | { mode: "all" };
/** A derived metric has no `all`: arithmetic across versions has no meaning. */
export type DerivedVersionSelection = { mode: "current" } | { mode: "number"; number: number };
export type QueryTimeMode = "series" | "range";
/**
 * `variance` and `stddev` are POPULATION statistics over the observations in
 * the output bucket, and `first`/`last` order by `(event_ts, value)` — so the
 * larger value wins a timestamp tie for `last` and the smaller for `first`.
 */
export type Aggregation =
  | { kind: "count" | "min" | "max" | "sum" | "avg" | "first" | "last" | "variance" | "stddev" | "approx_distinct" }
  | { kind: "percentiles"; values: number[] }
  | { kind: "top_values"; limit: number };
/**
 * Label predicates are set membership, not scalar comparison: a filter carries
 * one or more values, and `in`/`not_in` test the label against the whole set.
 * `not_like` tests every value as an independent SQL-LIKE pattern.
 */
export type LabelFilter = { label: string; op: "in" | "not_in" | "not_like"; values: string[] };

/**
 * What a request reads from. The two kinds are discriminated rather than
 * flattened because they carry genuinely different authority: a caller chooses
 * the aggregate for a base metric, while a derived metric's aggregates are
 * part of its published definition and a caller may not override them.
 */
export type MetricQuerySource = {
  kind: "metric";
  definitionId: string;
  version: VersionSelection;
  aggregation: Aggregation;
};
export type DerivedMetricQuerySource = {
  kind: "derived_metric";
  definitionId: string;
  version: DerivedVersionSelection;
};
export type QuerySource = MetricQuerySource | DerivedMetricQuerySource;

export type QueryRequest = {
  ranking?: SeriesRanking;
  downsample?: Downsample;
  /** Fixed duration into the past; timestamps remain on the requested timeline. */
  offsetSeconds?: number;
  /**
   * The namespace the source is expected to live in. It is required and always
   * checked against Postgres, so a caller holding a definition UUID from another
   * scope gets a not-found rather than a reading — and a later namespace-level
   * policy check has exactly one resource identifier to test.
   */
  namespaceId: string;
  source: QuerySource;
  from: string;
  to: string;
  /** Defaults to series. Range merges all selected stored buckets before finalizing. */
  timeMode?: QueryTimeMode;
  bucketSeconds?: number;
  groupBy: string[];
  filters: LabelFilter[];
  seriesLimit: number;
  pointLimit: number;
  /**
   * When true, the response omits output buckets whose interval has not yet
   * ended at the time the query is processed — a bucket `[B, B+W)` is dropped
   * while `now < B + W`. Late-arriving data for already-complete buckets is
   * unaffected; only the still-filling “current” bucket is held back. This is
   * the behavior Grafana wants on live dashboards so a half-filled bucket does
   * not read as a misleading trough; manual queries default to false.
   */
  excludeInProgress: boolean;
};

/** A request already narrowed to the base-metric branch. */
export type MetricQueryRequest = QueryRequest & { source: MetricQuerySource };
export type DerivedQueryRequest = QueryRequest & { source: DerivedMetricQuerySource };

export class QueryValidationError extends Error {
  constructor(public readonly fields: Record<string, string[]>) {
    super("Query request validation failed");
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function canonicalUtcMilliseconds(value: string): number {
  if (!ISO_UTC.test(value)) return NaN;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return NaN;
  const canonical = new Date(milliseconds).toISOString();
  const normalizedInput = value.includes(".")
    ? value.replace(/\.(\d{1,3})Z$/, (_, fraction: string) => `.${fraction.padEnd(3, "0")}Z`)
    : value.replace(/Z$/, ".000Z");
  return canonical === normalizedInput ? milliseconds : NaN;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
}

const SCALAR_KINDS = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "approx_distinct"];

/**
 * Parse the discriminated source. Nothing is deployed, so the old flat body is
 * rejected outright rather than accepted by a compatibility branch: a request
 * that still names a top-level `definitionId` is a caller that was never
 * migrated, and silently reading it as a metric source would hide that.
 */
function parseSource(body: Record<string, unknown>, fields: Record<string, string[]>): QuerySource {
  for (const legacy of ["definitionId", "version", "aggregation"]) {
    if (body[legacy] !== undefined) {
      fields.source = [`must be an object; ${legacy} is no longer a top-level field`];
      return { kind: "metric", definitionId: "", version: { mode: "current" }, aggregation: { kind: "count" } };
    }
  }
  const source = object(body.source);
  if (!source) {
    fields.source = ["must be an object naming a metric or equation source"];
    return { kind: "metric", definitionId: "", version: { mode: "current" }, aggregation: { kind: "count" } };
  }
  const kind = source.kind === "metric" || source.kind === "derived_metric" ? source.kind : null;
  if (!kind) fields.source = ["kind must be metric or derived_metric"];

  const definitionId = typeof source.definitionId === "string" && UUID.test(source.definitionId) ? source.definitionId : "";
  if (!definitionId) fields.definitionId = ["must be a UUID"];

  let version: VersionSelection = { mode: "current" };
  if (source.version !== undefined) {
    const candidate = object(source.version);
    if (candidate?.mode === "current") version = { mode: "current" };
    else if (candidate?.mode === "all") {
      if (kind === "derived_metric") fields.version = ["an equation cannot be queried across all versions"];
      else version = { mode: "all" };
    } else if (candidate?.mode === "number" && Number.isSafeInteger(candidate.number) && Number(candidate.number) > 0 && Number(candidate.number) <= MAX_VERSION) {
      version = { mode: "number", number: Number(candidate.number) };
    } else fields.version = ["must select current, all, or a version number between 1 and 2147483647"];
  }

  if (kind === "derived_metric") {
    // A derived metric's aggregates belong to its published version. Accepting
    // one here would let a caller silently change what the number means.
    if (source.aggregation !== undefined) fields.aggregation = ["is chosen by the equation, not the caller"];
    return { kind, definitionId, version: version as DerivedVersionSelection };
  }

  const aggregationInput = object(source.aggregation);
  let aggregation: Aggregation = { kind: "count" };
  if (typeof aggregationInput?.kind === "string" && SCALAR_KINDS.includes(aggregationInput.kind)) {
    aggregation = { kind: aggregationInput.kind as Aggregation["kind"] } as Aggregation;
  } else if (aggregationInput?.kind === "percentiles" && Array.isArray(aggregationInput.values)) {
    const values = aggregationInput.values;
    if (values.length < 1 || values.length > MAX_PERCENTILES || !values.every((p) => typeof p === "number" && Number.isFinite(p) && p > 0 && p < 1)) {
      fields.aggregation = ["percentiles must contain 1 through 8 finite values strictly between 0 and 1"];
    } else {
      aggregation = { kind: "percentiles", values: [...new Set(values)].sort((a, b) => a - b) };
    }
  } else if (aggregationInput?.kind === "top_values" && Number.isSafeInteger(aggregationInput.limit) && Number(aggregationInput.limit) >= 1 && Number(aggregationInput.limit) <= 20) {
    aggregation = { kind: "top_values", limit: Number(aggregationInput.limit) };
  } else fields.aggregation = ["is unsupported (top_values requires a limit from 1 through 20)"];

  return { kind: "metric", definitionId, version, aggregation };
}

export function parseQueryRequest(input: unknown): QueryRequest {
  const body = object(input);
  const fields: Record<string, string[]> = {};
  if (!body) throw new QueryValidationError({ body: ["must be an object"] });
  const source = parseSource(body, fields);
  const namespaceId = typeof body.namespaceId === "string" && UUID.test(body.namespaceId) ? body.namespaceId : "";
  if (!namespaceId) fields.namespaceId = ["must be a UUID"];

  const from = typeof body.from === "string" ? body.from : "";
  const to = typeof body.to === "string" ? body.to : "";
  const fromMs = canonicalUtcMilliseconds(from);
  const toMs = canonicalUtcMilliseconds(to);
  if (!Number.isFinite(fromMs)) fields.from = ["must be an ISO-8601 UTC timestamp ending in Z"];
  if (!Number.isFinite(toMs)) fields.to = ["must be an ISO-8601 UTC timestamp ending in Z"];
  if (Number.isFinite(fromMs) && Number.isFinite(toMs) && (toMs <= fromMs || toMs - fromMs > MAX_QUERY_RANGE_MS)) fields.range = ["must be non-empty and no longer than 31 days"];

  const offsetSeconds = body.offsetSeconds;
  if (offsetSeconds !== undefined && !validOffsetSeconds(offsetSeconds)) fields.offsetSeconds = [OFFSET_ERROR];
  if (validOffsetSeconds(offsetSeconds) && Number.isFinite(fromMs) && fromMs - offsetSeconds * 1000 < 0) fields.offsetSeconds = ["shifted range must not precede the Unix epoch"];

  let bucketSeconds: number | undefined;
  const timeMode = body.timeMode === undefined ? "series" : body.timeMode;
  if (timeMode !== "series" && timeMode !== "range") fields.timeMode = ["must be series or range"];
  let downsample: Downsample | undefined;
  if (body.downsample !== undefined) {
    const candidate = object(body.downsample);
    if (!candidate || candidate.method !== "lttb" || !Number.isSafeInteger(candidate.maxPointsPerSeries)
      || Number(candidate.maxPointsPerSeries) < 1 || Number(candidate.maxPointsPerSeries) > MAX_QUERY_POINTS
      || Object.keys(candidate).some(key => key !== "method" && key !== "maxPointsPerSeries")) {
      fields.downsample = ["must specify method lttb and maxPointsPerSeries from 1 through 50000"];
    } else downsample = { method: "lttb", maxPointsPerSeries: Number(candidate.maxPointsPerSeries) };
    if (timeMode === "range") fields.downsample = ["must be omitted for an entire-range query"];
  }
  if (body.bucketSeconds !== undefined) {
    if (!Number.isSafeInteger(body.bucketSeconds) || Number(body.bucketSeconds) <= 0 || Number(body.bucketSeconds) > MAX_QUERY_RANGE_MS / 1000) fields.bucketSeconds = ["must be a positive whole number no larger than 31 days"];
    else bucketSeconds = Number(body.bucketSeconds);
    if (timeMode === "range") fields.bucketSeconds = ["must be omitted for an entire-range query"];
  }

  const groupBy = stringArray(body.groupBy ?? []);
  if (!groupBy || groupBy.length > MAX_GROUP_BY_LABELS || new Set(groupBy).size !== groupBy.length || groupBy.some((label) => !label)) fields.groupBy = ["must contain at most 32 unique non-empty label names"];

  const filterInput = body.filters ?? [];
  const filters: LabelFilter[] = [];
  if (!Array.isArray(filterInput) || filterInput.length > MAX_LABEL_FILTERS) fields.filters = [`must contain at most ${MAX_LABEL_FILTERS} filters`];
  else for (const candidate of filterInput) {
    const filter = object(candidate);
    const values = filter ? stringArray(filter.values) : null;
    if (!filter || typeof filter.label !== "string" || !filter.label || typeof filter.op !== "string" || !["in", "not_in", "not_like"].includes(filter.op)) {
      fields.filters = ["must contain a label and one of in, not_in, or not_like"];
      break;
    }
    // An empty set has no defensible meaning: `in []` matches nothing and
    // `not_in []` matches everything, so both are caller mistakes.
    if (!values || values.length < 1 || values.length > MAX_FILTER_VALUES || new Set(values).size !== values.length) {
      fields.filters = [`must contain 1 through ${MAX_FILTER_VALUES} unique string values`];
      break;
    }
    filters.push({ label: filter.label, op: filter.op as LabelFilter["op"], values });
  }

  const seriesLimit = body.seriesLimit === undefined ? 100 : Number(body.seriesLimit);
  const pointLimit = body.pointLimit === undefined ? MAX_QUERY_POINTS : Number(body.pointLimit);
  if (!Number.isSafeInteger(seriesLimit) || seriesLimit < 1 || seriesLimit > MAX_QUERY_SERIES) fields.seriesLimit = ["must be from 1 through 1000"];
  if (!Number.isSafeInteger(pointLimit) || pointLimit < 1 || pointLimit > MAX_QUERY_POINTS) fields.pointLimit = ["must be from 1 through 50000"];

  let ranking: SeriesRanking | undefined;
  if (body.ranking !== undefined) {
    const candidate = object(body.ranking);
    if (!candidate || (candidate.direction !== "top" && candidate.direction !== "bottom")
      || (candidate.by !== "range" && candidate.by !== "peak" && candidate.by !== "latest")
      || !Number.isSafeInteger(candidate.limit) || Number(candidate.limit) < 1 || Number(candidate.limit) > MAX_QUERY_SERIES
      || Object.keys(candidate).some(key => !["direction", "limit", "by", "percentile"].includes(key))) {
      fields.ranking = ["choose top or bottom, a whole group count from 1 through 1000, and range, peak, or latest"];
    } else {
      ranking = { direction: candidate.direction as SeriesRanking["direction"], limit: Number(candidate.limit), by: candidate.by as SeriesRanking["by"] };
      if (source.kind === "metric" && source.aggregation.kind === "percentiles") {
        if (typeof candidate.percentile !== "number" || !source.aggregation.values.includes(candidate.percentile)) fields.ranking = ["choose a ranking percentile from the requested percentile levels"];
        else ranking.percentile = candidate.percentile;
      } else if (candidate.percentile !== undefined) fields.ranking = ["percentile is only supported for percentile functions"];
      if (timeMode === "range" && ranking.by !== "range") fields.ranking = ["entire-range stats must rank by range"];
      const measurements = source.kind === "metric" && source.aggregation.kind === "percentiles" ? source.aggregation.values.length : 1;
      if (ranking.limit * measurements > seriesLimit) fields.ranking = [`group count times ${measurements} measurement(s) must not exceed seriesLimit (${seriesLimit})`];
    }
  }

  let excludeInProgress = false;
  if (body.excludeInProgress !== undefined) {
    if (typeof body.excludeInProgress !== "boolean") fields.excludeInProgress = ["must be a boolean"];
    else excludeInProgress = body.excludeInProgress;
  }

  if (source.kind === "metric" && source.aggregation.kind === "top_values" && (downsample || ranking)) {
    fields.aggregation = ["top_values does not support chart sampling or group ranking"];
  }
  if (Object.keys(fields).length) throw new QueryValidationError(fields);
  return { ...(ranking ? { ranking } : {}), ...(downsample ? { downsample } : {}), ...(offsetSeconds === undefined ? {} : { offsetSeconds: offsetSeconds as number }), namespaceId, source, from, to, timeMode: timeMode as QueryTimeMode, bucketSeconds, groupBy: groupBy!, filters, seriesLimit, pointLimit, excludeInProgress };
}
