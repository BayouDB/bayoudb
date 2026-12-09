import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { buildEquationApiRequest, compileChartEquation, equationResponseToFrames, equationShape } from "../src/equation";
import { parseChartEquationRequest } from "../../web/lib/query/equation-contract";
import { renderFormulaSummary, renderFormulaText } from "../../web/lib/derived/formula";
import type { DerivedFormulaNode } from "../../web/lib/db/metadata-types";
import type { BayouEquationInput, BayouQuery } from "../src/types";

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

test("formula compilation refuses duplicate slots before building a request", () =>
  hegel.test(tc => {
    const slot = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
    const pinned = { ...query.equation!.inputs[0]!, slot };
    const equation = { expression: String.fromCharCode(65 + slot), inputs: [pinned, { ...pinned, version: tc.draw(gs.integers({ minValue: 1, maxValue: 100 })) }] };
    expect(compileChartEquation(equation)).toHaveProperty("error");
    expect(() => buildEquationApiRequest({ ...query, equation }, new Date(0), new Date(1))).toThrow();
  }));

test("formula wire AST uses stable sparse slots and preserves per-input filters, offsets and projections", () =>
  hegel.test(tc => {
    const [left, right] = tc.draw(gs.permutations([0, 1, 2, 3]));
    const op = tc.draw(gs.sampledFrom(["+", "-", "*", "/"] as const));
    const [leftVersion, rightVersion] = tc.draw(gs.tuples(gs.integers({ minValue: 1, maxValue: 100 }), gs.integers({ minValue: 1, maxValue: 100 })));
    const groupBy = tc.draw(gs.subsequences(["region", "zone", "platform"]));
    const narrower = tc.draw(gs.subsequences(groupBy));
    const values = tc.draw(gs.arrays(gs.text({ maxSize: 16 }), { minSize: 1, maxSize: 5, unique: true }));
    const range = tc.draw(gs.booleans());
    const filters = [{ label: "region", op: "in" as const, values }];
    const inputs = [
      { definitionId: query.equation!.inputs[0]!.definitionId!, aggregation: { kind: "sum" as const }, slot: left!, version: leftVersion, groupBy, offsetSeconds: "1h", filters: [...filters, { label: "draft", op: "in" as const, values: [] }] },
      { definitionId: query.equation!.inputs[1]!.definitionId!, aggregation: { kind: "sum" as const }, slot: right!, version: rightVersion, groupBy: narrower, filters: [] },
    ] satisfies [BayouEquationInput, BayouEquationInput];
    const equation = { expression: `${String.fromCharCode(65 + left!)} ${op} ${String.fromCharCode(97 + right!)}`, inputs, bucketSeconds: range ? "$inactive" : "2m" };
    const target: BayouQuery = { ...query, equation, timeMode: range ? "range" : "series" };
    const saved = structuredClone(target);
    const request = buildEquationApiRequest(target, new Date("2026-01-01"), new Date("2026-01-02"), true, 50);
    expect(request.formulaAst).toEqual({ kind: "binary", op, left: { kind: "input", slot: left }, right: { kind: "input", slot: right } });
    expect(request.inputs).toEqual([
      { ...inputs[0], version: { mode: "number", number: leftVersion }, offsetSeconds: 3600, filters },
      { ...inputs[1], version: { mode: "number", number: rightVersion } },
    ]);
    expect(parseChartEquationRequest(JSON.parse(JSON.stringify(request)))).toEqual(request);
    if (range) {
      expect(request).not.toHaveProperty("bucketSeconds");
      expect(request).not.toHaveProperty("downsample");
    } else {
      expect(request.bucketSeconds).toBe(120);
      expect(request.downsample).toEqual({ method: "lttb", maxPointsPerSeries: 50 });
    }
    expect(target).toEqual(saved);
  }));

test("reopening a formula from ASCII or display text preserves the exact operand tree", () =>
  hegel.test(tc => {
    const slots = tc.draw(gs.subsequences([0, 1, 2, 3], { minSize: 1 }));
    const atoms = gs.oneOf<DerivedFormulaNode>(
      gs.sampledFrom(slots).map(slot => ({ kind: "input", slot })),
      gs.integers({ minValue: -500, maxValue: 500 }).map(value => ({ kind: "constant", value: value / 4 })),
    );
    const subtree = (depth: number): gs.PrintableGenerator<DerivedFormulaNode> => {
      if (!depth) return atoms;
      const child = subtree(depth - 1);
      return gs.oneOf(atoms, child.map(operand => ({ kind: "negate", operand } as const)),
        gs.tuples(gs.sampledFrom(["+", "-", "*", "/"] as const), child, child).map(([op, left, right]) => ({ kind: "binary", op, left, right } as const)));
    };
    const variation = tc.draw(subtree(4));
    const ast = slots.reduceRight<DerivedFormulaNode>((right, slot) => ({ kind: "binary", op: "-", left: { kind: "input", slot }, right }), variation);
    const aliases = new Map(slots.map(slot => [slot, String.fromCharCode(65 + slot)]));
    const inputs = slots.map(slot => ({ ...query.equation!.inputs[0]!, slot }));
    for (const render of [renderFormulaText, renderFormulaSummary]) {
      const equation = { expression: render(ast, aliases), inputs };
      expect(compileChartEquation(equation)).toEqual({ ast });
    }
  }));
