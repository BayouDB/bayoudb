import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { ApplicationError } from "../errors/application-error";
import { parseSampledSeries, type SampledSeries } from "./sampling";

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

const sampledRuns = gs.arrays(
  gs.arrays(gs.integers({ minValue: -1000, maxValue: 1000 }), { minSize: 1, maxSize: 6 }),
  { minSize: 1, maxSize: 5 },
);

function sampledFixture(runs: number[][], removed: number) {
  const returned = runs.flat().length;
  const display = returned + runs.length - 1;
  const perRun = Math.max(...runs.map(values => values.length));
  const rows = runs.map((values, run) => ({ ...row, run_index: run + 1, run_count: runs.length,
    original_points: returned + removed, per_run_budget: perRun, effective_budget: display,
    points: values.map((value, i) => [100 * (run + 1) + 3 * i, value]),
  }));
  return { rows, returned, display };
}

test("sample parser keeps identity, labels and measurement separate across interleaved runs", () => hegel.test(tc => {
  const runs = tc.draw(sampledRuns);
  const removed = tc.draw(gs.integers({ minValue: 0, maxValue: 20 }));
  const { rows, returned, display } = sampledFixture(runs, removed);
  const identities = [
    { identity: "version_a", measurement_index: 0, labels: { region: "us", team: "red" }, base: 1000 },
    { identity: "version_a", measurement_index: 1, labels: { region: "us", team: "red" }, base: 2000 },
    { identity: "version_b", measurement_index: 0, labels: { region: "us", team: "red" }, base: 3000 },
    { identity: "version_a", measurement_index: 0, labels: { region: "uk", team: "red" }, base: 4000 },
  ];
  const input = rows.flatMap((run, index) => identities.map(({ identity, measurement_index, labels, base }) => ({
    ...run, identity, measurement_index,
    labels: index % 2 ? { team: labels.team, region: labels.region } : labels,
    points: run.points.map(([ts, value]) => [ts! + base, value]),
  })));
  const requested = display + tc.draw(gs.integers({ minValue: 0, maxValue: 20 }));
  const limits = { downsample: { method: "lttb" as const, maxPointsPerSeries: requested }, pointLimit: display * identities.length, seriesLimit: identities.length };
  const expected = identities.map<SampledSeries>(({ identity, measurement_index, labels, base }) => ({
    identity, measurementIndex: measurement_index, labels,
    points: runs.flatMap((values, run) => values.map((value, i) => ({
      bucket: new Date(1000 * (base + 100 * (run + 1) + 3 * i)).toISOString(), value,
      ...(run > 0 && i === 0 ? { breakBefore: true } : {}),
    }))),
    sampling: { method: "lttb", applied: removed > 0, originalPoints: returned + removed,
      returnedPoints: returned, requestedMaxPoints: requested, effectiveMaxPoints: display },
  }));
  expect(parseSampledSeries(text(...input), limits)).toEqual(expected);
  expect(() => parseSampledSeries(text(...input), { ...limits, pointLimit: limits.pointLimit - 1 })).toThrow(ApplicationError);
  expect(() => parseSampledSeries(text(...input), { ...limits, seriesLimit: limits.seriesLimit - 1 })).toThrow(ApplicationError);
}), 30_000);

test("sample parser rejects inconsistent or incomplete run metadata", () => hegel.test(tc => {
  const runs = tc.draw(gs.arrays(gs.arrays(gs.integers(), { minSize: 1, maxSize: 4 }), { minSize: 2, maxSize: 6 }));
  const { rows, display } = sampledFixture(runs, 1);
  const limits = { ...request, downsample: { ...request.downsample, maxPointsPerSeries: display + 1 }, pointLimit: display + 1 };
  const damaged = tc.draw(gs.integers({ minValue: 1, maxValue: rows.length - 1 }));
  const mutation = tc.draw(gs.sampledFrom(["missing", "duplicate", "differentBudget", "differentOriginal", "differentCount", "differentAllowance"] as const));
  const target = rows[damaged]!;
  const replacements = {
    missing: [], duplicate: [target, target],
    differentBudget: [{ ...target, effective_budget: display + 1 }],
    differentOriginal: [{ ...target, original_points: target.original_points + 1 }],
    differentCount: [{ ...target, run_count: rows.length + 1 }],
    differentAllowance: [{ ...target, per_run_budget: target.per_run_budget + 1 }],
  };
  const corrupt = [...rows.slice(0, damaged), ...replacements[mutation], ...rows.slice(damaged + 1)];
  expect(() => parseSampledSeries(text(...corrupt), limits)).toThrow("invalid data");
}));

test("sample parser accepts JSON integers and quoted UInt counters, not coercible shapes", () => hegel.test(tc => {
  const runs = tc.draw(sampledRuns);
  const { rows, display } = sampledFixture(runs, 0);
  const limits = { ...request, downsample: { ...request.downsample, maxPointsPerSeries: display }, pointLimit: display };
  const counter = tc.draw(gs.sampledFrom(["measurement_index", "run_index", "run_count", "original_points", "per_run_budget", "effective_budget"] as const));
  const presentation = tc.draw(gs.sampledFrom(["array", "boolean", "whitespace", "decimal", "null"] as const));
  const quoted = rows.map(run => ({ ...run, [counter]: String(run[counter]) }));
  expect(parseSampledSeries(text(...quoted), limits)).toEqual(parseSampledSeries(text(...rows), limits));
  const first = rows[0]!;
  const value = { array: [first[counter]], boolean: Boolean(first[counter]), whitespace: ` ${first[counter]} `,
    decimal: `${first[counter]}.0`, null: null }[presentation];
  expect(() => parseSampledSeries(text({ ...first, [counter]: value }, ...rows.slice(1)), limits)).toThrow("invalid data");
}));
