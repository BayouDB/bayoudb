import type { LabelDeclaration } from "@/lib/db/metadata-types";
import type { Aggregation, LabelFilter, QueryRequest, VersionSelection } from "@/lib/query/contract";
import type { QueryResponse } from "@/lib/query/types";

/**
 * The console authors filter values as text because it must reach LIKE patterns
 * and label values that discovery has not observed. `buildBrowserQuery` splits
 * the text into the request's value set, so a value containing a comma is not
 * expressible here — use the API directly for that.
 */
export type BrowserFilterDraft = { label: string; op: LabelFilter["op"]; values: string };

export type BrowserQueryState = {
  definitionId: string;
  versionMode: "current" | "number" | "all";
  versionNumber: string;
  fromLocal: string;
  toLocal: string;
  bucketSeconds: string;
  aggregation: Aggregation["kind"];
  percentiles: string;
  groupBy: string[];
  filters: BrowserFilterDraft[];
};

export type BrowserTableRow = {
  key: string;
  chartSeriesKey: string;
  version: number;
  labels: string;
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

export type BrowserDefinitionMetadata = {
  id: string;
  metricId: string;
  version: number;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: LabelDeclaration[];
  schedulingStatus?: "scheduled" | "unscheduled" | "disabled";
};

export type VersionQueryMetadata = Omit<BrowserDefinitionMetadata, "id" | "schedulingStatus">;
export type HistoryQueryShape =
  | { compatible: true; valueType: "numeric" | "string"; granularitySeconds: number; labels: VersionQueryMetadata["labels"] }
  | { compatible: false; reason: string };

function greatestCommonDivisor(left: number, right: number): number {
  while (right) [left, right] = [right, left % right];
  return left;
}

export function deriveHistoryQueryShape(versions: VersionQueryMetadata[]): HistoryQueryShape {
  if (!versions.length) return { compatible: false, reason: "No historical versions are available." };
  const valueType = versions[0]!.valueType;
  if (versions.some((version) => version.valueType !== valueType)) {
    return { compatible: false, reason: "History contains both numeric and string versions." };
  }
  const labelNames = versions[0]!.labels.map(({ name }) => name).sort();
  if (versions.some((version) => JSON.stringify(version.labels.map(({ name }) => name).sort()) !== JSON.stringify(labelNames))) {
    return { compatible: false, reason: "History contains incompatible label declarations." };
  }
  const granularitySeconds = versions.reduce((bucket, version) => {
    const divisor = greatestCommonDivisor(bucket, version.granularitySeconds);
    return (bucket / divisor) * version.granularitySeconds;
  }, 1);
  if (!Number.isSafeInteger(granularitySeconds)) {
    return { compatible: false, reason: "History has no safe shared output bucket." };
  }
  const declarations = new Map(versions[0]!.labels.map((label) => [label.name, label]));
  return {
    compatible: true,
    valueType,
    granularitySeconds,
    labels: labelNames.map((name) => declarations.get(name)!),
  };
}

export function localDateTime(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

export function initialBrowserQuery(definitions: BrowserDefinitionMetadata[], now = new Date()): BrowserQueryState {
  const selected = definitions.find(({ schedulingStatus }) => schedulingStatus === "scheduled") ?? definitions[0];
  return {
    definitionId: selected?.id ?? "",
    versionMode: "current",
    versionNumber: selected ? String(selected.version) : "1",
    fromLocal: localDateTime(new Date(now.getTime() - 60 * 60_000)),
    toLocal: localDateTime(now),
    bucketSeconds: selected ? String(selected.granularitySeconds) : "30",
    aggregation: selected?.valueType === "string" ? "approx_distinct" : "sum",
    percentiles: "0.5, 0.99, 0.999",
    groupBy: selected?.labels.map(({ name }) => name) ?? [],
    filters: [],
  };
}

function versionSelection(state: BrowserQueryState): VersionSelection {
  if (state.versionMode === "number") return { mode: "number", number: Number(state.versionNumber) };
  return { mode: state.versionMode };
}

export function buildBrowserQuery(state: BrowserQueryState): QueryRequest {
  const aggregation: Aggregation = state.aggregation === "percentiles"
    ? { kind: "percentiles", values: state.percentiles.split(",").map(Number).filter((value) => Number.isFinite(value)) }
    : { kind: state.aggregation as Exclude<Aggregation["kind"], "percentiles"> };
  return {
    definitionId: state.definitionId,
    version: versionSelection(state),
    from: new Date(state.fromLocal).toISOString(),
    to: new Date(state.toLocal).toISOString(),
    bucketSeconds: Number(state.bucketSeconds),
    aggregation,
    groupBy: state.groupBy,
    filters: state.filters
      .map(({ label, op, values }) => ({ label, op, values: [...new Set(values.split(",").map((value) => value.trim()).filter(Boolean))] }))
      .filter(({ values }) => values.length > 0),
    seriesLimit: 100,
    pointLimit: 50_000,
    excludeInProgress: false,
  };
}

export function queryTableRows(response: QueryResponse): BrowserTableRow[] {
  return response.series.flatMap((series, seriesIndex) => {
    const labels = Object.entries(series.labels).map(([key, value]) => `${key}=${value}`).join(", ") || "All labels";
    return series.points.flatMap((point, pointIndex) => {
      const measurements = typeof point.value === "number" ? [["value", point.value] as const] : Object.entries(point.value);
      return measurements.map(([measurement, value]) => ({
        key: `${seriesIndex}:${pointIndex}:${measurement}`,
        chartSeriesKey: `${series.metricId}:${JSON.stringify(series.labels)}:${measurement}`,
        version: series.version,
        labels,
        bucket: point.bucket,
        measurement: measurement === "value" ? "Value" : `p${Number(measurement) * 100}`,
        value,
      }));
    });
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
