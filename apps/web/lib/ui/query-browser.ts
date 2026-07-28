import type { Definition } from "@/components/control-plane/types";
import type { Aggregation, LabelFilter, QueryRequest, VersionSelection } from "@/lib/query/contract";
import type { QueryResponse } from "@/lib/query/types";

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
  filters: LabelFilter[];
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

export type BrowserChartLine = { key: string; points: string; markers: Array<{ x: number; y: number }> };

export function localDateTime(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

export function initialBrowserQuery(definitions: Definition[], now = new Date()): BrowserQueryState {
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
    filters: state.filters,
    seriesLimit: 100,
    pointLimit: 50_000,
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

export function queryChartLines(rows: BrowserTableRow[], width = 900, height = 220): BrowserChartLine[] {
  if (!rows.length) return [];
  const values = rows.map(({ value }) => value);
  const times = rows.map(({ bucket }) => Date.parse(bucket));
  const minValue = Math.min(...values);
  const valueSpan = Math.max(...values) - minValue || 1;
  const minTime = Math.min(...times);
  const timeSpan = Math.max(...times) - minTime;
  const grouped = new Map<string, BrowserTableRow[]>();
  for (const row of rows) grouped.set(row.chartSeriesKey, [...(grouped.get(row.chartSeriesKey) ?? []), row]);
  return [...grouped].map(([key, lineRows]) => {
    const markers = lineRows.map(({ bucket, value }) => ({
      x: timeSpan === 0 ? width / 2 : ((Date.parse(bucket) - minTime) / timeSpan) * width,
      y: height - 12 - ((value - minValue) / valueSpan) * (height - 24),
    }));
    return {
      key,
      markers,
      points: markers.map(({ x, y }) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" "),
    };
  });
}
