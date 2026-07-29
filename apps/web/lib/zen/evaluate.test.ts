import { describe, expect, test } from "bun:test";

import { evaluateZenReadout } from "./evaluate";

describe("Zen readout evaluation", () => {
  test("evaluates arithmetic over the sample payload", () => {
    expect(evaluateZenReadout("duration_ms - 2", '{"duration_ms": 50}')).toEqual({
      outcome: "value",
      kind: "number",
      text: "48",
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

  test("container results render as summaries, not serialized JSON", () => {
    expect(evaluateZenReadout("payload", '{"payload": {"a": 1, "b": 2}}')).toEqual({
      outcome: "value",
      kind: "object",
      text: "{2 fields}",
    });
  });

  test("filter sections evaluate to their boolean outcome", () => {
    expect(evaluateZenReadout("amount > 100", '{"amount": 150}', "filter")).toEqual({
      outcome: "value",
      kind: "boolean",
      text: "true",
    });
  });
});
