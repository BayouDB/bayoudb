import { expect, test } from "bun:test";
import { parseExactJson } from "../json/exact-json";
import { evaluatedValue } from "./result";
import { evaluateZenReadout } from "./evaluate";
import { previewDefinition, type ResolvedDefinitionDraft } from "./preview";

const json = '{"results":[{"player":"Ada","won":true},{"player":"Lin","won":false},{"player":"Sam","won":true}]}';
const expression = "filter(results, #.won == true)";
const draft: ResolvedDefinitionDraft = {
  namespaceId: "00000000-0000-4000-8000-000000000001",
  name: "wins", enabled: false, descriptors: [], valueExpression: expression,
  filterExpression: null, valueType: "numeric", rowSource: { kind: "event" },
  granularitySeconds: 30, labels: [], timestampSource: { kind: "wallClock" },
};

test("filter shows its actual array and both counting forms return a number", () => {
  const result = evaluateZenReadout(expression, json);
  expect(result).toMatchObject({ outcome: "value", kind: "array", truncated: false });
  if (result.outcome === "value") expect(JSON.parse(result.text)).toEqual([{ player: "Ada", won: true }, { player: "Sam", won: true }]);
  for (const source of ["len(" + expression + ")", "count(results, #.won == true)"]) {
    expect(evaluateZenReadout(source, json)).toMatchObject({ outcome: "value", kind: "number", text: "2" });
    expect(previewDefinition({ ...draft, valueExpression: source }, json).summary.emitted).toBe(1);
  }
});

test("incompatible measurements and event filters include actual typed outputs", () => {
  const failed = previewDefinition(draft, json).items[0];
  expect(failed).toMatchObject({ outcome: "failed", failure: { code: "value_not_numeric", actual: { kind: "array", truncated: false } } });
  if (failed?.outcome === "failed") {
    expect(failed.failure.message).toContain("requires a number");
    expect(failed.failure.message).toContain("len(...)");
    expect(JSON.parse(failed.failure.actual!.text)).toHaveLength(2);
  }
  expect(previewDefinition({ ...draft, valueType: "string", valueExpression: "123" }, json).items[0]).toMatchObject({ outcome: "failed", failure: { code: "value_not_string", actual: { kind: "number", text: "123" } } });
  expect(previewDefinition({ ...draft, filterExpression: expression }, json).failure).toMatchObject({ code: "filter_not_boolean", actual: { kind: "array" } });
});

test("display previews bound arrays, depth, and strings and mark truncation", () => {
  for (const value of [Array.from({ length: 1000 }, (_, i) => ({ i })), "x".repeat(10000), { a: { b: { c: { d: { e: { f: { g: true } } } } } } }]) {
    const result = evaluatedValue(value);
    expect(result.truncated).toBeTrue();
    expect(result.text.length).toBeLessThanOrEqual(4097);
  }
  expect(evaluatedValue([])).toEqual({ kind: "array", text: "[]", truncated: false });
  expect(evaluatedValue(null)).toEqual({ kind: "null", text: "null", truncated: false });
  expect(evaluatedValue(parseExactJson('{"decimal":42.5000,"large":9007199254740993}')).text).toContain("9007199254740993");
});
