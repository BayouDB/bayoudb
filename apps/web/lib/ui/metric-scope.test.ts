import { expect, test } from "bun:test";
import { newMetricAssociation } from "./metric-scope";

const descriptor = {
  id: "descriptor",
  selectors: [
    { path: "eventName" },
    { path: "accountId" },
    { path: "live" },
    { path: "optional" },
    { path: "kind", expected: { type: "string" as const, value: "checkout" } },
  ],
};

test("catalog handoff binds every index key with exact scalar types and numeric precision", () => {
  expect(newMetricAssociation(descriptor, {
    eventName: '"purchase"', accountId: "9007199254740993.123", live: "false", optional: "null", kind: '"checkout"',
  })).toEqual({
    descriptorId: descriptor.id,
    keyBinding: [
      { path: "eventName", values: [{ type: "string", value: "purchase" }] },
      { path: "accountId", values: [{ type: "number", value: "9007199254740993.123" }] },
      { path: "live", values: [{ type: "boolean", value: false }] },
      { path: "optional", values: [{ type: "null" }] },
    ],
  });
});

test("missing or invalid catalog keys cannot silently widen the event scope", () => {
  const cases: Record<string, string>[] = [{}, { eventName: "{}" }, { eventName: '"purchase"' }];
  for (const keyValues of cases) {
    expect(() => newMetricAssociation(descriptor, keyValues)).toThrow("no longer matches");
  }
});

test("ordinary authoring keeps keys unfinished and exact-only descriptors need no bindings", () => {
  expect(newMetricAssociation(descriptor).keyBinding?.every(entry => entry.values.length === 0)).toBe(true);
  expect(newMetricAssociation({ ...descriptor, selectors: [descriptor.selectors[4]!] }, {})).toEqual({ descriptorId: descriptor.id });
});
