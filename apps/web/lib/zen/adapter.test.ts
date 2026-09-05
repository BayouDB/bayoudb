import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { assertValidZenExpressions, parseVendorFailureMessage, validateZenExpressions } from "./adapter";
import { previewDefinition, type ResolvedDefinitionDraft } from "./preview";

describe("Zen 0.55 expression adapter", () => {
  test("parses Linux native errors with appended stack backtraces", () => {
    expect(parseVendorFailureMessage(
      '{"type":"vmError","source":"Opcode Add: Unsupported type"}\n\nStack backtrace:\n   0: <unknown>',
    )).toEqual({ type: "vmError", source: "Opcode Add: Unsupported type" });
  });

  test("normalizes parser diagnostics to the edited section and offsets", () => {
    const [item] = validateZenExpressions("payload.", "");
    expect(item).toMatchObject({ code: "zen_parse_error", section: "value", start: 8, end: 8 });
    expect(item?.message).toContain("Expected a property");
  });

  test("native byte spans point at the correct character after multibyte text", () => {
    expect(validateZenExpressions('"é" + @')[0]).toMatchObject({ start: 6, end: 7, message: "Unmatched symbol: @" });
    expect(validateZenExpressions('"😀" + @')[0]).toMatchObject({ start: 7, end: 8 });
    expect(validateZenExpressions('"😀" + (2 *)')[0]).toMatchObject({ start: 11, end: 12 });
  });

  test("does not confuse runtime null arithmetic with a compile failure", () => {
    expect(validateZenExpressions("payload.amount + 2", "payload.enabled == true")).toEqual([]);
  });

  test("server-side save validation rejects malformed expressions", () => {
    expect(() => assertValidZenExpressions("1 +", null)).toThrow("Request validation failed");
    expect(() => assertValidZenExpressions("payload.amount", "payload.")).toThrow("Request validation failed");
  });

  test("matches the shared Rust expression fixtures", async () => {
    const fixtures = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../../../fixtures/extraction/zen-cross-runtime.json"), "utf8")) as Array<{
      valueExpression: string; filterExpression: string | null; valueType: "numeric" | "string"; event: Record<string, unknown>; outcome: string; value?: string;
    }>;
    for (const fixture of fixtures) {
      const draft: ResolvedDefinitionDraft = { namespaceId: "00000000-0000-4000-8000-000000000001", name: "fixture", enabled: false, descriptors: [], valueExpression: fixture.valueExpression, filterExpression: fixture.filterExpression, valueType: fixture.valueType, granularitySeconds: 30, rowSource: { kind: "event" }, labels: [], timestampSource: { kind: "wallClock" } };
      const result = previewDefinition(draft, JSON.stringify(fixture.event), 60);
      if (fixture.outcome === "filtered") expect(result.filter.outcome).toBe("skipped");
      else expect(result.items[0]).toMatchObject({ outcome: "emitted", value: { type: fixture.valueType, value: fixture.value! } });
    }
  });
});
