import { expect, test } from "bun:test";
import { buildEquationApiRequest, compileChartEquation, equationResponseToFrames, equationShape } from "../src/equation";
import { parseChartEquationRequest } from "../../web/lib/query/equation-contract";
import type { BayouQuery } from "../src/types";

const query: BayouQuery = {
  refId: "C", namespaceId: "11111111-1111-4111-8111-111111111111", sourceKind: "inline_equation",
  equation: { expression: "A / C * 100", name: "Error %", inputs: [0, 2].map((slot) => ({ slot, definitionId: "22222222-2222-4222-8222-222222222222", version: 2, aggregation: { kind: "sum" }, filters: [], groupBy: ["region"] })) },
};

test("visible expression compiles to the real Query API contract, keeping sparse slots and pinned versions", () => {
  const request = buildEquationApiRequest(query, new Date("2026-01-01"), new Date("2026-01-02"), true);
  expect(parseChartEquationRequest(request)).toEqual(request);
  expect(request.inputs.map((input) => input.slot)).toEqual([0, 2]);
  expect(request.excludeInProgress).toBe(true);
  expect(JSON.stringify(request)).not.toContain("expression");
  for (const expression of ["A /", "A + B", "A", "1", "sum(A)", "(".repeat(2000) + "A"]) {
    const target = { ...query, equation: { ...query.equation!, expression } };
    expect(compileChartEquation(target.equation).error).toBeDefined();
    expect(() => buildEquationApiRequest(target, new Date(), new Date())).toThrow();
  }
});

test("range equations omit widths and render a single numeric field without gap markers", () => {
  const target = { ...query, timeMode: "range" as const, equation: { ...query.equation!, bucketSeconds: 60 } };
  const request = buildEquationApiRequest(target, new Date("2026-01-01"), new Date("2026-01-02"));
  expect(request.timeMode).toBe("range");
  expect(request).not.toHaveProperty("bucketSeconds");
  expect(parseChartEquationRequest(request).timeMode).toBe("range");
  const frames = equationResponseToFrames({ apiVersion: "v1", source: { kind: "inline_equation", namespaceId: query.namespaceId! }, from: request.from, to: request.to,
    series: [{ labels: { region: "us" }, points: [{ bucket: request.from, value: 25 }] }],
  }, target);
  expect(frames[0]!.length).toBe(1);
  expect(frames[0]!.fields).toEqual([{ name: "Error %", type: "number", values: [25], labels: { region: "us" }, config: { displayName: "Error % region=us" } }]);
});

test("equation frames name the result and labels without inventing a version", () => {
  const frames = equationResponseToFrames({ apiVersion: "v1", source: { kind: "inline_equation", namespaceId: query.namespaceId! }, from: "", to: "", bucketSeconds: 60, series: [{ labels: { region: "us" }, points: [{ bucket: "2026-01-01", value: 25 }] }] }, query);
  expect(frames[0]!.name).toBe("Error % region=us");
  expect(frames[0]!.refId).toBe("C");
  expect(frames[0]!.fields[1]!.values).toEqual([25]);
  expect(equationShape(query.equation!.inputs, [])).toEqual({ labels: [], minimum: 0 });
});


test("sparse equation buckets produce a null gap without expanding every absent bucket", () => {
  const frames = equationResponseToFrames({ apiVersion: "v1", source: { kind: "inline_equation", namespaceId: query.namespaceId! }, from: "", to: "", bucketSeconds: 60,
    series: [{ labels: {}, points: [{ bucket: "2026-01-01T00:00:00Z", value: 1 }, { bucket: "2026-01-31T00:00:00Z", value: 2 }] }] }, query);
  expect(frames[0]!.fields[1]!.values).toEqual([1, null, 2]);
  expect(frames[0]!.length).toBe(3);
});

test("saved full and partial totals preserve each input's grouping on the wire", () => {
  for (const groupBy of [[], ["region"]]) {
    const target: BayouQuery = { ...query, equation: { ...query.equation!, inputs: [
      { ...query.equation!.inputs[0]!, groupBy: ["region", "platform"] },
      { ...query.equation!.inputs[1]!, groupBy },
    ] } };
    const restored = JSON.parse(JSON.stringify(target)) as BayouQuery;
    const request = buildEquationApiRequest(restored, new Date("2026-01-01"), new Date("2026-01-02"));
    expect(parseChartEquationRequest(request).inputs.map((input) => input.groupBy)).toEqual([["region", "platform"], groupBy]);
    expect(request).not.toHaveProperty("groupBy");
  }
  const invalid = { ...query.equation!, inputs: [
    { ...query.equation!.inputs[0]!, groupBy: ["region"] },
    { ...query.equation!.inputs[1]!, groupBy: ["platform"] },
  ] };
  expect(compileChartEquation(invalid).error).toContain("must also be selected on A");
  expect(() => buildEquationApiRequest({ ...query, equation: invalid }, new Date(), new Date())).toThrow();
});

test("input time offsets survive panel persistence and reach the API with distinguishable legends", () => {
  const target: BayouQuery = { ...query, offsetSeconds: "1h", equation: { ...query.equation!, name: undefined, expression: "A - C",
    inputs: query.equation!.inputs.map((input) => ({ ...input, offsetSeconds: input.slot === 2 ? "1d" : undefined })) } };
  const restored = JSON.parse(JSON.stringify(target));
  const request = buildEquationApiRequest(restored, new Date("2026-01-02"), new Date("2026-01-03"));
  expect(parseChartEquationRequest(request)).toEqual(request);
  expect(request.offsetSeconds).toBe(3600);
  expect(request.inputs.map(({ offsetSeconds }) => offsetSeconds)).toEqual([undefined, 86400]);
  const frames = equationResponseToFrames({ apiVersion: "v1", source: { kind: "inline_equation", namespaceId: query.namespaceId! },
    from: request.from, to: request.to, bucketSeconds: 30, series: [{ labels: {}, points: [{ bucket: request.from, value: 10 }] }] }, restored);
  expect(frames[0]!.name).toBe("A - C (C 1d ago) · 1h ago");
  expect(frames[0]!.fields[0]!.values).toEqual([Date.parse(request.from)]);
});

test("sampled equations use explicit gaps rather than treating selection spacing as missing data", () => {
  const request = buildEquationApiRequest(query, new Date("2026-01-01"), new Date("2026-01-02"), false, 1000);
  expect(parseChartEquationRequest(request).downsample).toEqual({ method: "lttb", maxPointsPerSeries: 1000 });
  const frame = equationResponseToFrames({ apiVersion: "v1", source: { kind: "inline_equation", namespaceId: query.namespaceId! }, from: "", to: "", bucketSeconds: 5,
    series: [{ labels: {}, sampling: { method: "lttb", applied: true, originalPoints: 1000, returnedPoints: 3, requestedMaxPoints: 1000, effectiveMaxPoints: 1000 },
      points: [{ bucket: "2026-01-01T00:00:00Z", value: 1 }, { bucket: "2026-01-01T00:10:00Z", value: 2 }, { bucket: "2026-01-01T01:00:00Z", value: 3, breakBefore: true }] }] }, query)[0]!;
  expect(frame.fields[1]!.values).toEqual([1, 2, null, 3]);
  expect(frame.meta?.notices).toHaveLength(1);
  expect(buildEquationApiRequest({ ...query, sampling: "off" }, new Date(), new Date(), false, 100)).not.toHaveProperty("downsample");
});
