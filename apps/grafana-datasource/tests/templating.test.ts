import { expect, test } from "bun:test";
import { BayouTemplating, hasTemplate } from "../src/templating";
import { templateService } from "./template-service";
import type { BayouQuery } from "../src/types";

const labels = ["us,east", "quote'\"", "path\\one", "50%_done", "$not_a_variable", ""];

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
