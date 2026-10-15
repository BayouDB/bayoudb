import { expect, test } from "bun:test";
import { parseSampledSeries } from "./sampling";

const request = { downsample: { method: "lttb" as const, maxPointsPerSeries: 8 }, pointLimit: 7, seriesLimit: 1 };
const row = { identity: "metric", labels: { region: "us" }, measurement_index: 0, run_index: 1,
  original_points: 20, run_count: 2, per_run_budget: 3, effective_budget: 7, sampling_error: "", points: [[100, 1], [105, 2], [110, 3]] };
const text = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");

test("explicit gaps consume budget while sampled timestamp spacing does not create gaps", () => {
  const series = parseSampledSeries(text(row, { ...row, run_index: 2, points: [[200, 4], [250, 5], [300, 6]] }), request)[0]!;
  expect(series.points.filter(p => p.breakBefore)).toEqual([{ bucket: new Date(200_000).toISOString(), value: 4, breakBefore: true }]);
  expect(series.sampling).toEqual({ method: "lttb", applied: true, originalPoints: 20, returnedPoints: 6, requestedMaxPoints: 8, effectiveMaxPoints: 7 });
  expect(() => parseSampledSeries(text(row, { ...row, run_index: 2, points: [[200, 4], [250, 5], [300, 6]] }), { ...request, pointLimit: 6 })).toThrow();
});

test("sampling errors and corrupt points cannot become plausible partial output", () => {
  for (const bad of ["invalid", "series", "budget"]) expect(() => parseSampledSeries(text({ ...row, sampling_error: bad }), request)).toThrow();
  for (const patch of [{ points: [[100, null]] }, { points: [[100, 1], [100, 2]] }, { labels: { region: 1 } }, { original_points: "NaN" }]) {
    expect(() => parseSampledSeries(text({ ...row, ...patch }), request)).toThrow();
  }
  expect(parseSampledSeries("", request)).toEqual([]);
});
