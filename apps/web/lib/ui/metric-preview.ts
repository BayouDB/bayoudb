import type { Measurement, QueryResponse } from "@/lib/query/types";

export type BrowserTableRow = {
  key: string;
  chartSeriesKey: string;
  version: number;
  labels: string;
  labelsMap?: Record<string, string>;
  bucket: string;
  measurement: string;
  value: number;
};

/**
 * The chart's wire shape: one row per bucket, one numeric column per series.
 * Recharts consumes rows, not lines, so nothing here knows about pixels.
 */
export type BrowserChartData = {
  series: string[];
  points: Array<{ bucket: string } & Record<string, number>>;
};

/**
 * Preserve meaningful measurement precision without exposing binary Float64
 * artifacts such as 1359.3999999999999 in operator-facing tables.
 */
export function formatMeasurementValue(value: number): string {
  return value.toLocaleString(undefined, { maximumSignificantDigits: 12 });
}

export function sortBrowserSources<
  T extends { definitionId: string; kind: "metric" | "derived_metric"; name: string },
>(sources: readonly T[]): T[] {
  return [...sources].sort((left, right) =>
    left.name.toLowerCase().localeCompare(right.name.toLowerCase()) ||
    left.kind.localeCompare(right.kind) ||
    left.definitionId.localeCompare(right.definitionId));
}


export function measurementLabel(measurement: Measurement): string {
  if (measurement.kind === "top_values") return `top values: ${measurement.value}`;
  if (measurement.kind === "derived") return "equation";
  if (measurement.kind === "percentile") return `p${measurement.level * 100}`;
  return measurement.aggregation.replace("_", " ");
}

function measurementKey(measurement: Measurement): string {
  if (measurement.kind === "top_values") return `top:${measurement.value}`;
  if (measurement.kind === "derived") return "derived";
  return measurement.kind === "percentile" ? `p:${measurement.level}` : `a:${measurement.aggregation}`;
}

export function queryTableRows(response: QueryResponse): BrowserTableRow[] {
  return response.series.flatMap((series, seriesIndex) => {
    const labels = Object.entries(series.labels).map(([key, value]) => `${key}=${value}`).join(", ") || "All labels";
    const measurement = measurementLabel(series.measurement);
    const chartSeriesKey = `${series.sourceVersionId}:${JSON.stringify(series.labels)}:${measurementKey(series.measurement)}`;
    return series.points.map((point, pointIndex) => ({
      key: `${seriesIndex}:${pointIndex}`,
      chartSeriesKey,
      version: series.version,
      labels,
      labelsMap: series.labels,
      bucket: point.bucket,
      measurement,
      value: point.value,
    }));
  });
}

/**
 * Pivots table rows into chart rows, bucket-ascending.
 *
 * A series with no value in a bucket is *absent* from that point rather than
 * zero: Recharts breaks the line across an undefined key, which is the honest
 * rendering of "this series reported nothing here".
 */
export function queryChartData(rows: BrowserTableRow[]): BrowserChartData {
  const series: string[] = [];
  const seen = new Set<string>();
  const buckets = new Map<string, Record<string, number>>();
  for (const { chartSeriesKey, bucket, value } of rows) {
    if (!seen.has(chartSeriesKey)) {
      seen.add(chartSeriesKey);
      series.push(chartSeriesKey);
    }
    const point = buckets.get(bucket) ?? {};
    point[chartSeriesKey] = value;
    buckets.set(bucket, point);
  }
  const points = [...buckets]
    .sort(([left], [right]) => Date.parse(left) - Date.parse(right))
    .map(([bucket, values]) => Object.assign({ bucket }, values));
  return { series, points };
}
