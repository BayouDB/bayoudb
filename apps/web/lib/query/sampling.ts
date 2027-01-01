import { ApplicationError, ResourceLimitError } from "../errors/application-error";

export type Downsample = { method: "lttb"; maxPointsPerSeries: number };
export type SamplingMetadata = {
  method: "lttb";
  applied: boolean;
  originalPoints: number;
  returnedPoints: number;
  requestedMaxPoints: number;
  effectiveMaxPoints: number;
};
export type SampledPoint = { bucket: string; value: number; breakBefore?: boolean };
export type SamplingRequest = { downsample?: Downsample; pointLimit: number; seriesLimit: number };

/** Input is a trusted SELECT of identity, labels, measurement_index, ts, value.
 * Scalar budget discovery deliberately re-evaluates the same finalized input.
 * No LIMIT may appear before this stage. Only validated integers are rendered.
 */
export function samplingSql(input: string, request: SamplingRequest, bucketSeconds: number, safeIntegers = false): string {
  const target = request.downsample!.maxPointsPerSeries;
  if (!Number.isSafeInteger(target) || target < 1 || target > 50_000) throw new Error("Invalid sampling budget");
  return `WITH
sample_source AS (${input}),
sample_series AS (
  SELECT identity, labels, measurement_index,
    arraySort(groupArray((ts, value))) AS raw_points,
    countIf(NOT isFinite(value)${safeIntegers ? " OR abs(value) > 9007199254740991 OR value != trunc(value)" : ""}) AS invalid_points
  FROM sample_source GROUP BY identity, labels, measurement_index
),
sample_runs AS (
  SELECT *, arraySplit((p, gap) -> gap, raw_points,
    arrayMap(i -> i > 1 AND raw_points[i].1 - raw_points[greatest(1, i - 1)].1 > ${bucketSeconds}, arrayEnumerate(raw_points))) AS runs
  FROM sample_series
),
(SELECT (sum(length(runs)), max(length(runs)), count(), max(arrayMax(arrayMap(r -> length(r), runs))), sum(invalid_points),
  sum(length(raw_points) + length(runs) - 1), max(length(raw_points) + length(runs) - 1)) FROM sample_runs) AS sample_stats,
sample_stats.6 <= ${request.pointLimit} AND sample_stats.7 <= ${target} AS all_points_fit,
if(all_points_fit, toInt64(sample_stats.4),
  least(intDiv(toInt64(${target}) - toInt64(sample_stats.2) + 1, greatest(toInt64(1), toInt64(sample_stats.2))),
      intDiv(toInt64(${request.pointLimit}) - toInt64(sample_stats.1) + toInt64(sample_stats.3), greatest(toInt64(1), toInt64(sample_stats.1))))) AS run_allowance,
toUInt64(greatest(toInt64(1), run_allowance)) AS sample_size
SELECT identity, labels, measurement_index, run_index,
  any(length(raw_points)) AS original_points,
  any(length(runs)) AS run_count,
  sample_size AS per_run_budget,
  if(all_points_fit, toUInt64(${target}), least(toUInt64(${target}), toUInt64(sample_size * any(length(runs)) + any(length(runs)) - 1))) AS effective_budget,
  multiIf(sample_stats.5 > 0, 'invalid', sample_stats.3 > ${request.seriesLimit}, 'series',
    run_allowance < 1 OR (run_allowance = 1 AND sample_stats.4 > 1), 'budget', '') AS sampling_error,
  largestTriangleThreeBuckets(sample_size)(point.1, point.2) AS points
FROM sample_runs
ARRAY JOIN runs AS run, arrayEnumerate(runs) AS run_index
ARRAY JOIN run AS point
GROUP BY identity, labels, measurement_index, run_index
ORDER BY identity, measurement_index, labels, run_index
LIMIT ${request.pointLimit + 1}
FORMAT JSONEachRow`;
}

export type SampledSeries = { identity: string; measurementIndex: number; labels: Record<string, string>; points: SampledPoint[]; sampling: SamplingMetadata };
const invalid = () => new ApplicationError("upstream", "Aggregate query service returned invalid data");

function sampleCounter(value: unknown): number {
  // ClickHouse quotes 64-bit integers in JSONEachRow by default.
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) return Number(value);
  return typeof value === "number" ? value : NaN;
}

export function parseSampledSeries(text: string, request: SamplingRequest): SampledSeries[] {
  let rows: unknown[];
  try { rows = text.trim() ? text.trimEnd().split("\n").map(line => JSON.parse(line)) : []; } catch { throw invalid(); }
  const series = new Map<string, SampledSeries>();
  const runs = new Map<string, { seen: number; expected: number; perRun: number }>();
  let displayPoints = 0;
  for (const candidate of rows) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw invalid();
    const row = candidate as Record<string, unknown>;
    if (row.sampling_error === "series") throw new ResourceLimitError({ seriesLimit: ["query result exceeds the requested series limit"] });
    if (row.sampling_error === "budget") throw new ResourceLimitError({ downsample: ["point budget is too small to preserve every series, gap, and endpoint; increase Max data points or narrow the query"] });
    if (row.sampling_error !== "" || typeof row.identity !== "string" || !row.labels || typeof row.labels !== "object" || Array.isArray(row.labels) || !Array.isArray(row.points) || !row.points.length) throw invalid();
    const entries = Object.entries(row.labels);
    if (entries.some(([, value]) => typeof value !== "string")) throw invalid();
    const labels = Object.fromEntries(entries.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) as Record<string, string>;
    const [measurementIndex, runIndex, originalPoints, runCount, perRun, effective] = [row.measurement_index, row.run_index, row.original_points, row.run_count, row.per_run_budget, row.effective_budget].map(sampleCounter);
    if (![measurementIndex, runIndex, originalPoints, runCount, perRun, effective].every(Number.isSafeInteger) || measurementIndex! < 0 || runIndex! < 1 || runIndex! > runCount! || originalPoints! < 1 || perRun! < 1 || effective! < 1 || effective! > request.downsample!.maxPointsPerSeries || row.points.length > perRun!) throw invalid();
    const key = JSON.stringify([row.identity, measurementIndex, labels]);
    let current = series.get(key);
    if (!current) {
      if (series.size >= request.seriesLimit) throw new ResourceLimitError({ seriesLimit: ["query result exceeds the requested series limit"] });
      current = { identity: row.identity, measurementIndex: measurementIndex!, labels, points: [], sampling: {
        method: "lttb", applied: false, originalPoints: originalPoints!, returnedPoints: 0,
        requestedMaxPoints: request.downsample!.maxPointsPerSeries,
        effectiveMaxPoints: effective!,
      } };
      series.set(key, current);
      runs.set(key, { seen: 0, expected: runCount!, perRun: perRun! });
    }
    const progress = runs.get(key)!;
    if (runIndex !== progress.seen + 1 || runCount !== progress.expected || perRun !== progress.perRun || originalPoints !== current.sampling.originalPoints || effective !== current.sampling.effectiveMaxPoints) throw invalid();
    progress.seen++;
    for (const [index, point] of row.points.entries()) {
      if (!Array.isArray(point) || point.length !== 2 || !point.every(v => typeof v === "number" && Number.isFinite(v))) throw invalid();
      const time = new Date(point[0] * 1000);
      if (!Number.isFinite(time.getTime())) throw invalid();
      const bucket = time.toISOString();
      if (current.points.length && bucket <= current.points.at(-1)!.bucket) throw invalid();
      const gap = runIndex! > 1 && index === 0;
      current.points.push({ bucket, value: point[1], ...(gap ? { breakBefore: true } : {}) });
      displayPoints += gap ? 2 : 1;
      if (displayPoints > request.pointLimit) throw new ResourceLimitError({ pointLimit: ["query result exceeds the requested point limit"] });
    }
  }
  if ([...runs.values()].some(run => run.seen !== run.expected)) throw invalid();
  for (const current of series.values()) {
    current.sampling.returnedPoints = current.points.length;
    current.sampling.applied = current.points.length < current.sampling.originalPoints;
    const displayed = current.points.length + current.points.filter(point => point.breakBefore).length;
    if (displayed > current.sampling.effectiveMaxPoints || current.points.length > current.sampling.originalPoints) throw invalid();
  }
  return [...series.values()];
}
