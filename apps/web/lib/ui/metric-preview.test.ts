import { expect, test } from "bun:test";
import { formatMeasurementValue, measurementLabel, queryChartData, queryTableRows } from "./metric-preview";

const METRIC_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987a";
const VERSION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987b";
const DERIVED_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987d";
const DERIVED_VERSION_ID = "018f47a8-20cf-7af7-8f14-4fe57df0987e";
const DEFAULT_NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09700";

test("measurement values hide binary floating-point noise without rounding useful precision away", () => {
  expect(formatMeasurementValue(1359.3999999999999)).toBe("1,359.4");
  expect(formatMeasurementValue(0.0001234567890123)).toBe("0.000123456789012");
});

test("names each measurement the way an operator reads it", () => {
  expect(measurementLabel({ kind: "derived" })).toBe("equation");
  expect(measurementLabel({ kind: "aggregate", aggregation: "approx_distinct" })).toBe("approx distinct");
  expect(measurementLabel({ kind: "percentile", level: 0.999 })).toBe("p99.9");
});

test("charts each series and measurement independently without connecting unrelated points", () => {
  const percentile = (level: number, region: string, points: Array<{ bucket: string; value: number }>) => ({
    sourceVersionId: VERSION_ID,
    version: 2,
    measurement: { kind: "percentile" as const, level },
    labels: { region },
    points,
  });
  const rows = queryTableRows({
    apiVersion: "v1", source: { namespaceId: DEFAULT_NAMESPACE_ID, kind: "metric", definitionId: METRIC_ID }, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
    series: [
      percentile(0.5, "eu", [{ bucket: "2027-01-15T08:00:00Z", value: 10 }, { bucket: "2027-01-15T08:05:00Z", value: 11 }]),
      percentile(0.99, "eu", [{ bucket: "2027-01-15T08:00:00Z", value: 20 }, { bucket: "2027-01-15T08:05:00Z", value: 21 }]),
      percentile(0.5, "us", [{ bucket: "2027-01-15T08:00:00Z", value: 30 }]),
      percentile(0.99, "us", [{ bucket: "2027-01-15T08:00:00Z", value: 40 }]),
    ],
  });
  const chart = queryChartData(rows);
  expect(chart.series).toHaveLength(4);
  expect(chart.points.map(({ bucket }) => bucket)).toEqual(["2027-01-15T08:00:00Z", "2027-01-15T08:05:00Z"]);
  // A bucket a series never reported omits the key entirely, so the line breaks instead of dropping to zero.
  expect(chart.series.map((key) => chart.points.filter((point) => point[key] !== undefined).length)).toEqual([2, 2, 1, 1]);
});

test("a derived response charts one series per label set", () => {
  const rows = queryTableRows({
    apiVersion: "v1", source: { namespaceId: DEFAULT_NAMESPACE_ID, kind: "derived_metric", definitionId: DERIVED_ID }, from: "2027-01-15T08:00:00Z", to: "2027-01-15T09:00:00Z",
    series: [{ sourceVersionId: DERIVED_VERSION_ID, version: 3, measurement: { kind: "derived" }, labels: { region: "us" }, points: [{ bucket: "2027-01-15T08:00:00Z", value: 12.5 }] }],
  });
  expect(rows).toEqual([{
    key: "0:0",
    chartSeriesKey: `${DERIVED_VERSION_ID}:{"region":"us"}:derived`,
    version: 3,
    labels: "region=us",
    labelsMap: { region: "us" },
    bucket: "2027-01-15T08:00:00Z",
    measurement: "equation",
    value: 12.5,
  }]);
});
