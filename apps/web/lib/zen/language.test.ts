import { expect, test } from "bun:test";
import { evaluateExpressionSync } from "@gorules/zen-engine";
import {
  activeFunction,
  completionSpan,
  expressionReferences,
  functionParameters,
  functionSnippet,
  nearestField,
  zenReference,
} from "./language";
import { referenceExample } from "./examples";

for (const entry of zenReference.filter((e) => e.type !== "variable")) {
  test(`documented ${entry.methodFor ? "date." : ""}${entry.label} example runs on the installed Zen engine`, () => {
    const example = referenceExample(entry);
    expect(example).not.toBeNull();
    expect(() => evaluateExpressionSync(example!, {})).not.toThrow();
  });
}
test("optional arguments stay in documentation but are omitted from insertion", () => {
  const round = zenReference.find((e) => e.label === "round")!;
  expect(functionParameters(round)).toEqual([
    { name: "num", optional: false },
    { name: "digits", optional: true },
  ]);
  expect(functionSnippet(round)).toBe("round(${num})");
  expect(functionSnippet(zenReference.find((e) => e.label === "add")!)).toBe(
    "add(${amount})",
  );
});
test("cursor replacement covers only its token and nested argument help follows the active call", () => {
  expect(completionSpan("round(duratn_ms, 2) + tax", 11)).toEqual({
    from: 6,
    to: 15,
    text: "durat",
  });
  expect(completionSpan("d().ye + 2", 6)).toEqual({
    from: 3,
    to: 6,
    text: ".ye",
  });
  expect(activeFunction("round(abs(amount), 2)", 12)?.entry.label).toBe("abs");
  expect(activeFunction("round(abs(amount), 2)", 20)?.argument).toBe(1);
  expect(activeFunction("round(", 6)?.entry.label).toBe("round");
  expect(activeFunction('d().add(2, "day")', 11)?.entry.methodFor).toBe("Date");
});
test("reference warnings ignore literals, callback fields and function or method names", () => {
  expect(
    expressionReferences('map(items, #.price + tax) + len("missing.path")').map(
      (r) => r.path,
    ),
  ).toEqual(["items", "tax"]);
  expect(
    expressionReferences("event.data.value + item.price").map((r) => r.path),
  ).toEqual(["event.data.value", "item.price"]);
  expect(expressionReferences('d("2026-09-05").year()')).toEqual([]);
  expect(
    nearestField("duraton_ms", [{ path: "duration_ms" }, { path: "region" }]),
  ).toBe("duration_ms");
  expect(nearestField("foo", [{ path: "bar" }])).toBeNull();
});
test("date documentation corrections match runtime types and argument order", () => {
  expect(
    evaluateExpressionSync('d("2026-09-05").set("day", 1).day()', {}),
  ).toBe(1);
  expect(
    evaluateExpressionSync('d("2026-09-05").isBefore(d("2026-09-06"))', {}),
  ).toBe(true);
  expect(zenReference.find((e) => e.label === "isBefore")?.detail).toContain(
    "boolean",
  );
  expect(
    evaluateExpressionSync(
      referenceExample(zenReference.find((e) => e.label === "format")!)!,
      {},
    ),
  ).toBe("2026-09-05");
});
