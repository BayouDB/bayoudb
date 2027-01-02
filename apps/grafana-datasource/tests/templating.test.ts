import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { BayouTemplating, hasTemplate } from "../src/templating";
import { templateService } from "./template-service";
import type { BayouQuery } from "../src/types";

const labels = ["us,east", "quote'\"", "path\\one", "50%_done", "$not_a_variable", ""];

test("set analysis resolves an optional identity alias without requiring one", () => {
  const template = new BayouTemplating(templateService({ identity: "Players" }));
  for (const identityDomain of [undefined, "", "$identity"]) {
    const operation = { kind: "set", output: "intersection", ...(identityDomain === undefined ? {} : { identityDomain }) } as const;
    const target: BayouQuery = { refId: "A", sourceKind: "analysis", analysis: { operation, inputs: [] } };
    expect(template.query(target).analysis!.operation).toEqual(identityDomain === "$identity" ? { ...operation, identityDomain: "Players" } : operation);
    expect(target.analysis!.operation).toEqual(operation);
  }
});

test("multi-values and default All remain exact JSON literals, with no delimiter splitting", () => {
  const template = new BayouTemplating(templateService({ region: labels }));
  for (const token of ["$region", "${region}", "[[region]]"]) {
    expect(template.values(token)).toEqual(labels);
  }
  expect(template.list(["literal", "$region", "us,east"])).toEqual(["literal", ...labels]);
  expect(template.filters([{ label: "region", op: "not_in", values: ["$region"] }])[0]!.values).toEqual(labels);
});

test("embedded values expand with correlation for repeated tokens and do not reinterpret selected text", () => {
  const template = new BayouTemplating(templateService({ region: ["us", "eu"], zone: ["1", "2"], literal: "$zone" }));
  expect(template.values("$region/$zone/$region")).toEqual(["us/1/us", "us/2/us", "eu/1/eu", "eu/2/eu"]);
  expect(template.values("$literal/$zone")).toEqual(["$zone/1", "$zone/2"]);
});

test("explicit Grafana formatting requests one formatted value, while custom All remains literal", () => {
  const template = new BayouTemplating(templateService({ region: ["us,east", "eu"], all: ".*" }));
  expect(template.values("${region:csv}")).toEqual(["us,east,eu"]);
  expect(template.values("[[region:json]]")).toEqual(['["us,east","eu"]']);
  expect(template.values("$all")).toEqual([".*"]);
});

test("repeated panels use scoped values over the dashboard's whole selection", () => {
  const template = new BayouTemplating(templateService({ region: ["us", "eu"] }), { region: { value: "eu", text: "Europe" } });
  expect(template.scalar("$region")).toBe("eu");
});

test("unknown, empty, multi-valued scalar and over-budget substitutions fail instead of widening queries", () => {
  const template = new BayouTemplating(templateService({ empty: [], multi: ["us", "eu"], many: Array.from({ length: 51 }, (_, i) => String(i)) }));
  expect(() => template.values("$unknown")).toThrow("Unresolved");
  expect(() => template.values("$empty")).toThrow("no selected values");
  expect(() => template.scalar("$multi")).toThrow("more than 1");
  expect(() => template.values("$many")).toThrow("more than 50");
  expect(template.values("")).toEqual([""]);
  expect(hasTemplate("[[region]]")).toBe(true);
});

test("populated filters reject empty resolved labels without rejecting empty values or unfinished rows", () => {
  const template = new BayouTemplating(templateService({ dimension: "", emptyValue: "" }));
  const filter = { label: "$dimension", op: "in" as const, values: ["EU"] };
  const input = { slot: 0, aggregation: { kind: "avg" as const }, filters: [filter], groupBy: [] };
  for (const target of [
    { refId: "A", filters: [filter] },
    { refId: "A", sourceKind: "derived_metric", filters: [filter] },
    { refId: "A", sourceKind: "inline_equation", equation: { expression: "A", inputs: [input] } },
    { refId: "A", sourceKind: "analysis", analysis: { operation: { kind: "trend", output: "slope" }, inputs: [input] } },
  ] satisfies BayouQuery[]) {
    expect(() => template.query(target)).toThrow("Filter label $dimension must not be empty");
  }
  const unfinished = { ...filter, values: [] };
  expect(template.filters([unfinished, { ...filter, label: "region", values: ["$emptyValue"] }])).toEqual([
    unfinished, { ...filter, label: "region", values: [""] },
  ]);
});

test("only finite numeric constants can substitute into arithmetic", () => {
  const template = new BayouTemplating(templateService({ scale: 42.5, negative: "-2", attack: "1 + B", nan: "NaN" }));
  expect(template.expression("A * $scale / $negative")).toBe("A * (42.5) / (-2)");
  expect(() => template.expression("A * $attack")).toThrow("finite number");
  expect(() => template.expression("A * $nan")).toThrow("finite number");
});

test("interpolation clones metric, derived and equation targets without rewriting saved templates", () => {
  const template = new BayouTemplating(templateService({ namespace: "ns", metric: "id", label: "region", region: ["us", "eu"], scale: 100 }));
  const target: BayouQuery = { refId: "A", namespaceId: "$namespace", definitionId: "$metric", filters: [{ label: "$label", op: "in", values: ["$region"] }],
    groupBy: ["$label"], aggregations: [{ kind: "sum", groupBy: ["$label"] }], equation: { expression: "A * $scale", name: "${region:text}",
      inputs: [{ slot: 0, definitionId: "$metric", version: 1, aggregation: { kind: "sum" }, filters: [{ label: "region", op: "in", values: ["$region"] }], groupBy: ["$label"] }] } };
  const original = structuredClone(target);
  const result = template.query(target);
  expect(result.namespaceId).toBe("ns");
  expect(result.definitionId).toBe("id");
  expect(result.filters![0]!.values).toEqual(["us", "eu"]);
  expect(template.query({ ...target, sourceKind: "derived_metric" }).groupBy).toEqual(["region"]);
  expect(result.aggregations![0]!.groupBy).toEqual(["region"]);
  const equation = template.query({ ...target, sourceKind: "inline_equation" }).equation!;
  expect(equation.expression).toBe("A * (100)");
  expect(equation.name).toBe("us + eu");
  expect(equation.inputs[0]!.definitionId).toBe("id");
  expect(target).toEqual(original);
});


test("inactive editor drafts and unfinished filter rows cannot break the active query", () => {
  const template = new BayouTemplating(templateService({}));
  const target: BayouQuery = { refId: "A", namespaceId: "ns", definitionId: "id", filters: [{ label: "$unknown", op: "in", values: [] }],
    equation: { expression: "A * $unknown", inputs: [] } };
  expect(() => template.query(target)).not.toThrow();
  expect(() => template.query({ ...target, sourceKind: "inline_equation", definitionId: "$unknown", equation: { expression: "A", inputs: [] } })).not.toThrow();
});

test("granularity variables resolve to numeric seconds for metric, derived, and formula requests", async () => {
  const { buildApiRequest, buildDerivedApiRequest } = await import("../src/contract");
  const { buildEquationApiRequest } = await import("../src/equation");
  const from = new Date("2026-01-01T00:00:00Z"), to = new Date("2026-01-01T01:00:00Z");
  const template = new BayouTemplating(templateService({ granularity: "1m" }), { granularity: { value: "5m" } });
  const target: BayouQuery = { refId: "A", namespaceId: "ns", definitionId: "id", bucketSeconds: "$granularity",
    equation: { expression: "A", bucketSeconds: "${granularity}", inputs: [{ slot: 0, definitionId: "id", version: 1, aggregation: { kind: "avg" }, filters: [], groupBy: [] }] } };
  expect(buildApiRequest(template.query(target), { kind: "avg" }, from, to).bucketSeconds).toBe(300);
  expect(buildDerivedApiRequest(template.query({ ...target, sourceKind: "derived_metric" }), from, to).bucketSeconds).toBe(300);
  expect(buildEquationApiRequest(template.query({ ...target, sourceKind: "inline_equation" }), from, to).bucketSeconds).toBe(300);
  expect(target.bucketSeconds).toBe("$granularity");
  expect(target.equation!.bucketSeconds).toBe("${granularity}");
});

test("granularity validates seconds and durations, rejecting ambiguous or invalid variable values", () => {
  const target: BayouQuery = { refId: "A", bucketSeconds: "$interval" };
  for (const [value, seconds] of [[30, 30], ["300", 300], ["30s", 30], ["1m", 60], ["0.5h", 1800], ["1d", 86400], ["1w", 604800], ["31d", 2678400]] as const) {
    expect(new BayouTemplating(templateService({ interval: value })).query(target).bucketSeconds).toBe(seconds);
  }
  for (const value of ["", "0", "-1", "NaN", "Infinity", "0.5s", "32d", "1m + 1m", "1ms", "1M", "$other", ["1m", "5m"]]) {
    expect(() => new BayouTemplating(templateService({ interval: value })).query(target)).toThrow();
  }
  expect(() => new BayouTemplating(templateService({})).query(target)).toThrow("Unresolved");
});

test("range stats and inactive query drafts ignore granularity variables", () => {
  const template = new BayouTemplating(templateService({}));
  const target: BayouQuery = { refId: "A", timeMode: "range", bucketSeconds: "$missing", equation: { expression: "1", bucketSeconds: "$missing", inputs: [] } };
  expect(template.query(target).bucketSeconds).toBeUndefined();
  expect(template.query({ ...target, sourceKind: "inline_equation" }).equation!.bucketSeconds).toBeUndefined();
  expect(() => template.query({ ...target, timeMode: "series", bucketSeconds: 60 })).not.toThrow();
  expect(() => template.query({ ...target, timeMode: "series", sourceKind: "inline_equation", equation: { ...target.equation!, bucketSeconds: 60 } })).not.toThrow();
});

test("time offsets resolve scalar variables for targets and inputs without altering saved text", () => {
  const template = new BayouTemplating(templateService({ offset: "1d" }));
  const query: BayouQuery = { refId: "A", offsetSeconds: "$offset", sourceKind: "inline_equation", equation: { expression: "A", inputs: [
    { slot: 0, aggregation: { kind: "sum" }, groupBy: [], filters: [], offsetSeconds: "$offset" },
  ] } };
  const result = template.query(query);
  expect(result.offsetSeconds).toBe(86400);
  expect(result.equation!.inputs[0]!.offsetSeconds).toBe(86400);
  expect(query.offsetSeconds).toBe("$offset");
  expect(query.equation!.inputs[0]!.offsetSeconds).toBe("$offset");
  expect(() => new BayouTemplating(templateService({ offset: ["1d", "1w"] })).query(query)).toThrow();
});

test("unformatted references expand as a literal Cartesian product, with repeated tokens correlated", () =>
  hegel.test(tc => {
    const literal = gs.text({ alphabet: "a,\"'%\\é中\0\n$[]{}", maxSize: 24 });
    const left = [...tc.draw(gs.sets(literal, { minSize: 1, maxSize: 7 }), "left")];
    const right = [...tc.draw(gs.sets(literal, { minSize: 1, maxSize: 7 }), "right")];
    const token = tc.draw(gs.sampledFrom(["$left", "${left}", "[[left]]"]));
    const template = new BayouTemplating(templateService({ left, right }));
    expect(hasTemplate(`${token}/$right`)).toBe(true);
    expect(template.values(`<${token}>:$right:<${token}>`)).toEqual(
      left.flatMap(a => right.map(b => `<${a}>:${b}:<${a}>`)),
    );
  }));

test("filter expansions admit exactly 50 distinct selections and reject larger selections", () =>
  hegel.test(tc => {
    const count = tc.draw(gs.oneOf(gs.sampledFrom([49, 50, 51]), gs.integers({ minValue: 49, maxValue: 100 })));
    const prefix = tc.draw(gs.text({ maxSize: 12 }));
    const values = Array.from({ length: count }, (_, i) => `${prefix}:${i}`);
    const template = new BayouTemplating(templateService({ region: values, duplicate: values[0]! }));
    const filters = [{ label: "region", op: "in" as const, values: ["$region", "$duplicate"] }];
    if (count <= 50) expect(template.filters(filters)).toEqual([{ ...filters[0], values }]);
    else expect(() => template.filters(filters)).toThrow("more than 50");
  }));

test("interpolation reports empty, unknown, and ambiguous selections in the active scope only", () =>
  hegel.test(tc => {
    const invalid = tc.draw(gs.sampledFrom(["empty", "missing", "multi"] as const));
    const values = tc.draw(gs.arrays(gs.text({ maxSize: 12 }), { minSize: 2, maxSize: 8, unique: true }));
    const scoped = tc.draw(gs.text({ maxSize: 12 }));
    const saved: BayouQuery = { refId: "A", namespaceId: `$${invalid}`, timeMode: "range", bucketSeconds: "$missing" };
    const srv = templateService({ empty: [], multi: values });
    expect(() => new BayouTemplating(srv).query(saved)).toThrow({ empty: "no selected values", missing: "Unresolved", multi: "more than 1" }[invalid]);
    expect(new BayouTemplating(srv, { [invalid]: { value: scoped, text: "selection" } }).query(saved)).toMatchObject({ namespaceId: scoped, bucketSeconds: undefined });
    expect(saved.namespaceId).toBe(`$${invalid}`);
    expect(saved.bucketSeconds).toBe("$missing");
  }));

test("formula substitutions preserve signed decimal numbers and reject nonnumeric selections", () =>
  hegel.test(tc => {
    const number = tc.draw(gs.integers({ minValue: -100_000, maxValue: 100_000 }));
    const power = tc.draw(gs.integers({ minValue: -20, maxValue: 20 }));
    const numeric = `${number}.5e${power}`;
    const invalid = tc.draw(gs.sampledFrom(["", "NaN", "Infinity", "1e309", `${numeric}x`, `${numeric} + 1`, "0x20"]));
    const template = new BayouTemplating(templateService({ numeric: ` ${numeric} `, invalid }));
    expect(template.expression("A * $numeric")).toBe(`A * (${numeric})`);
    expect(() => template.expression("A * $invalid")).toThrow("one finite number");
  }));
