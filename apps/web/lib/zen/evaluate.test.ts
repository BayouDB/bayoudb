import { describe, expect, test } from "bun:test";

import { evaluateZenReadout } from "./evaluate";

describe("Zen readout evaluation", () => {
  test("evaluates arithmetic over the sample payload", () => {
    expect(evaluateZenReadout("duration_ms - 2", '{"duration_ms": 50}')).toEqual({
      outcome: "value",
      kind: "number",
      text: "48",
      truncated: false,
    });
  });

  test("a plain missing path reports missing, not an error", () => {
    expect(evaluateZenReadout("missing", "{}")).toEqual({ outcome: "missing" });
  });

  test("parse failures surface the offending character span", () => {
    const result = evaluateZenReadout("duration_ms -", "{}");
    expect(result).toMatchObject({
      outcome: "invalid",
      diagnostic: { code: "zen_parse_error", section: "value", start: 13, end: 13 },
    });
  });

  test("runtime type failures report the cleaned vendor message", () => {
    const result = evaluateZenReadout("'a' - 1", "{}");
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.message).not.toContain("Stack backtrace");
  });

  test("invalid event JSON is reported separately from expression failures", () => {
    expect(evaluateZenReadout("duration_ms", "not json")).toMatchObject({ outcome: "event_error" });
  });

  test("container results show their bounded JSON value", () => {
    expect(evaluateZenReadout("payload", '{"payload": {"a": 1, "b": 2}}')).toEqual({
      outcome: "value",
      kind: "object",
      text: '{\n  "a": 1,\n  "b": 2\n}',
      truncated: false,
    });
  });

  test("filter sections evaluate to their boolean outcome", () => {
    expect(evaluateZenReadout("amount > 100", '{"amount": 150}', "filter")).toEqual({
      outcome: "value",
      kind: "boolean",
      text: "true",
      truncated: false,
    });
  });
});
test("filter readouts stay event-scoped even when given an array row source", () => {
  expect(evaluateZenReadout(
    "accepted == true",
    '{"accepted":true,"data":[{"accepted":false}]}',
    "filter",
    { kind: "array", expression: "data" },
  )).toEqual({ outcome: "value", kind: "boolean", text: "true", truncated: false });
});

test("array readouts evaluate each item against a plain event/item context", () => {
  expect(evaluateZenReadout("item.value * event.multiplier", '{"multiplier":2,"data":[{"value":5},{"value":12}]}', "value", { kind: "array", expression: "data" })).toEqual({
    outcome: "values",
    candidates: 2,
    evaluated: 2,
    missing: 0,
    failed: 0,
    kind: "number",
    examples: ["10", "24"],
  });
});
test("array readouts preserve source-ordered duplicate examples", () => {
  expect(evaluateZenReadout(
    "item.value",
    '{"data":[{"value":5},{"value":5},{"value":12},{"value":5}]}',
    "value",
    { kind: "array", expression: "data" },
  )).toEqual({
    outcome: "values",
    candidates: 4,
    evaluated: 4,
    missing: 0,
    failed: 0,
    kind: "number",
    examples: ["5", "5", "12"],
  });
});


test("array readouts distinguish empty and invalid sources without evaluating items", () => {
  const rowSource = { kind: "array" as const, expression: "data" };
  expect(evaluateZenReadout("item.value", "{}", "value", rowSource)).toMatchObject({ outcome: "row_source_error", code: "array_source_missing" });
  expect(evaluateZenReadout("item.value", '{"data":null}', "value", rowSource)).toMatchObject({ outcome: "row_source_error", code: "array_source_missing" });
  expect(evaluateZenReadout("item.value", '{"data":{}}', "value", rowSource)).toMatchObject({ outcome: "row_source_error", code: "array_source_not_array" });
  expect(evaluateZenReadout("item.value", '{"data":[]}', "value", rowSource)).toEqual({
    outcome: "values",
    candidates: 0,
    evaluated: 0,
    missing: 0,
    failed: 0,
    kind: null,
    examples: [],
  });
  const tooMany = JSON.stringify({ data: Array.from({ length: 1_025 }, () => ({ value: 1 })) });
  expect(evaluateZenReadout("item.value", tooMany, "value", rowSource)).toMatchObject({ outcome: "row_source_error", code: "array_items_limit_exceeded" });
});

test("array readouts report a mixed kind when successful values differ", () => {
  expect(evaluateZenReadout(
    "item.value",
    '{"data":[{"value":5},{"value":"ready"}]}',
    "value",
    { kind: "array", expression: "data" },
  )).toEqual({
    outcome: "values",
    candidates: 2,
    evaluated: 2,
    missing: 0,
    failed: 0,
    kind: "mixed",
    examples: ["5", "ready"],
  });
});
