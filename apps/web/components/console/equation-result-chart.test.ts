import { expect, test } from "bun:test";
import { resultChartData } from "./equation-result-chart";

test("a missing bucket creates a chart gap without filling or changing observed values", () => {
  const data = resultChartData([{ labels: { region: "us" }, points: [{ bucket: "2026-01-01T00:00:00Z", value: 1 }, { bucket: "2026-01-01T00:02:00Z", value: 3 }] }], 60);
  expect(data.rows.map((row) => row.series0)).toEqual([1, null, 3]);
  expect(data.keys[0]!.label).toBe("region=us");
});

test("null formula outputs remain gaps and series keys do not include label text", () => {
  const data = resultChartData([{ labels: { "bad]css": "<tag>" }, points: [{ bucket: "2026-01-01T00:00:00Z", value: null }] }], 30);
  expect(data.rows[0]!.series0).toBeNull();
  expect(data.keys[0]!.key).toBe("series0");
});
