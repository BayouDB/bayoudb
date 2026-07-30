export const MAX_QUERY_RANGE_MS = 31 * 24 * 60 * 60 * 1000;
export const MAX_QUERY_SERIES = 1_000;
export const MAX_QUERY_POINTS = 50_000;
export const MAX_PERCENTILES = 8;
export const MAX_GROUP_BY_LABELS = 32;
export const MAX_LABEL_FILTERS = 20;
export const MAX_FILTER_VALUES = 50;

export type VersionSelection = { mode: "current" } | { mode: "number"; number: number } | { mode: "all" };
/**
 * `variance` and `stddev` are POPULATION statistics over the observations in
 * the output bucket, and `first`/`last` order by `(event_ts, value)` — so the
 * larger value wins a timestamp tie for `last` and the smaller for `first`.
 */
export type Aggregation =
  | { kind: "count" | "min" | "max" | "sum" | "avg" | "first" | "last" | "variance" | "stddev" | "approx_distinct" }
  | { kind: "percentiles"; values: number[] };
/**
 * Label predicates are set membership, not scalar comparison: a filter carries
 * one or more values, and `in`/`not_in` test the label against the whole set.
 * `not_like` tests every value as an independent SQL-LIKE pattern.
 */
export type LabelFilter = { label: string; op: "in" | "not_in" | "not_like"; values: string[] };
export type QueryRequest = {
  definitionId: string;
  version: VersionSelection;
  from: string;
  to: string;
  bucketSeconds?: number;
  aggregation: Aggregation;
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

export class QueryValidationError extends Error {
  constructor(public readonly fields: Record<string, string[]>) {
    super("Query request validation failed");
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function canonicalUtcMilliseconds(value: string): number {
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

export function parseQueryRequest(input: unknown): QueryRequest {
  const body = object(input);
  const fields: Record<string, string[]> = {};
  if (!body) throw new QueryValidationError({ body: ["must be an object"] });
  const definitionId = typeof body.definitionId === "string" && UUID.test(body.definitionId) ? body.definitionId : "";
  if (!definitionId) fields.definitionId = ["must be a UUID"];

  let version: VersionSelection = { mode: "current" };
  if (body.version !== undefined) {
    const candidate = object(body.version);
    if (candidate?.mode === "current" || candidate?.mode === "all") version = { mode: candidate.mode };
    else if (candidate?.mode === "number" && Number.isSafeInteger(candidate.number) && Number(candidate.number) > 0) version = { mode: "number", number: Number(candidate.number) };
    else fields.version = ["must select current, all, or a positive version number"];
  }

  const from = typeof body.from === "string" ? body.from : "";
  const to = typeof body.to === "string" ? body.to : "";
  const fromMs = canonicalUtcMilliseconds(from);
  const toMs = canonicalUtcMilliseconds(to);
  if (!Number.isFinite(fromMs)) fields.from = ["must be an ISO-8601 UTC timestamp ending in Z"];
  if (!Number.isFinite(toMs)) fields.to = ["must be an ISO-8601 UTC timestamp ending in Z"];
  if (Number.isFinite(fromMs) && Number.isFinite(toMs) && (toMs <= fromMs || toMs - fromMs > MAX_QUERY_RANGE_MS)) fields.range = ["must be non-empty and no longer than 31 days"];

  let bucketSeconds: number | undefined;
  if (body.bucketSeconds !== undefined) {
    if (!Number.isSafeInteger(body.bucketSeconds) || Number(body.bucketSeconds) <= 0 || Number(body.bucketSeconds) > MAX_QUERY_RANGE_MS / 1000) fields.bucketSeconds = ["must be a positive whole number no larger than 31 days"];
    else bucketSeconds = Number(body.bucketSeconds);
  }

  const aggregationInput = object(body.aggregation);
  let aggregation: Aggregation = { kind: "count" };
  const scalarKinds = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "approx_distinct"];
  if (aggregationInput && scalarKinds.includes(String(aggregationInput.kind))) {
    aggregation = { kind: aggregationInput.kind as Aggregation["kind"] } as Aggregation;
  } else if (aggregationInput?.kind === "percentiles" && Array.isArray(aggregationInput.values)) {
    const values = aggregationInput.values;
    if (values.length < 1 || values.length > MAX_PERCENTILES || !values.every((p) => typeof p === "number" && Number.isFinite(p) && p > 0 && p < 1)) {
      fields.aggregation = ["percentiles must contain 1 through 8 finite values strictly between 0 and 1"];
    } else {
      aggregation = { kind: "percentiles", values: [...new Set(values)].sort((a, b) => a - b) };
    }
  } else fields.aggregation = ["is unsupported"];

  const groupBy = stringArray(body.groupBy ?? []);
  if (!groupBy || groupBy.length > MAX_GROUP_BY_LABELS || new Set(groupBy).size !== groupBy.length || groupBy.some((label) => !label)) fields.groupBy = ["must contain at most 32 unique non-empty label names"];

  const filterInput = body.filters ?? [];
  const filters: LabelFilter[] = [];
  if (!Array.isArray(filterInput) || filterInput.length > MAX_LABEL_FILTERS) fields.filters = [`must contain at most ${MAX_LABEL_FILTERS} filters`];
  else for (const candidate of filterInput) {
    const filter = object(candidate);
    const values = filter ? stringArray(filter.values) : null;
    if (!filter || typeof filter.label !== "string" || !filter.label || !["in", "not_in", "not_like"].includes(String(filter.op))) {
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

  let excludeInProgress = false;
  if (body.excludeInProgress !== undefined) {
    if (typeof body.excludeInProgress !== "boolean") fields.excludeInProgress = ["must be a boolean"];
    else excludeInProgress = body.excludeInProgress;
  }

  if (Object.keys(fields).length) throw new QueryValidationError(fields);
  return { definitionId, version, from, to, bucketSeconds, aggregation, groupBy: groupBy!, filters, seriesLimit, pointLimit, excludeInProgress };
}
