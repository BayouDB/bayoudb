import { expect, test } from "bun:test";

import { arraySourcePaths, createPayloadLookup, payloadPaths, rowContextPaths, rowPathReadout, valueAtPath } from "./payload-paths";

test("a reusable payload lookup preserves exact values and rejects absent or inherited paths", () => {
  const lookup = createPayloadLookup('{"payload":{"id":9007199254740993,"amount":42.5,"empty":null},"items":[1]}');
  expect(lookup("payload.id")).toEqual({ found: true, kind: "number", text: "9007199254740993" });
  expect(lookup("payload.amount")).toEqual({ found: true, kind: "number", text: "42.5" });
  expect(lookup("payload.empty")).toMatchObject({ found: true, kind: "null" });
  for (const path of ["", "payload.missing", "payload..id", "toString", "__proto__", "items.0"]) {
    expect(lookup(path).found).toBe(false);
  }
  expect(createPayloadLookup("{")("payload.id").found).toBe(false);
  expect(createPayloadLookup("")("payload.id").found).toBe(false);
});

test("retains exact numeric previews in ordinary payload paths", () => {
  const result = payloadPaths('{"amount":9007199254740993,"data":[{"value":5}]}');
  expect(result.paths.find(({ path }) => path === "amount")).toMatchObject({ kind: "number", preview: "9007199254740993" });
  expect(valueAtPath('{"amount":9007199254740993}', "amount")).toEqual({ found: true, kind: "number", text: "9007199254740993" });
});

test("offers only event-root arrays as row-source candidates", () => {
  expect(arraySourcePaths('{"data":[{"value":5}],"nested":{"items":[]}}').paths.map(({ path }) => path)).toEqual(["data", "nested.items"]);
});

test("derives item samples only from successful numeric/string values in source order", () => {
  const result = rowContextPaths('{"data":[{"value":5},{"value":null},{"value":true},{"value":5},{"other":1}]}', "data");
  const value = result.itemPaths.find(({ path }) => path === "item.value");
  expect(value).toMatchObject({
    kind: "number",
    relativePath: "value",
    sampleCount: 2,
    missingCount: 2,
    failedCount: 1,
    successfulKind: "number",
    examples: ["5", "5"],
  });
  expect(rowPathReadout(value!)).toBe("2 numeric values · 5, 5");
});

test("discovers a union of heterogeneous item fields with stable examples", () => {
  const result = rowContextPaths('{"appName":"foo","data":[{"region":"A","value":5},{"region":"B","value":12,"extra":true}]}', "data");
  expect(result.candidates).toBe(2);
  expect(result.itemObjects).toBe(2);
  expect(result.sourceState).toBe("array");
  expect(result.itemPaths.find(({ path }) => path === "item.value")).toMatchObject({
    kind: "number",
    relativePath: "value",
    sampleCount: 2,
    examples: ["5", "12"],
  });
  expect(rowPathReadout(result.itemPaths.find(({ path }) => path === "item.value")!)).toBe("2 numeric values · 5, 12");
  expect(result.eventPaths.find(({ path }) => path === "event.appName")).toMatchObject({ scope: "event", relativePath: "appName" });
});

test("preserves missing, non-array, and empty array source states", () => {
  expect(rowContextPaths('{"data":[]}', "data").sourceState).toBe("array");
  expect(rowContextPaths('{"data":null}', "data").sourceState).toBe("missing");
  expect(rowContextPaths("{}", "data").sourceState).toBe("missing");
  expect(rowContextPaths('{"data":{"value":5}}', "data").sourceState).toBe("non-array");
});

test("empty arrays remain selectable but do not invent item fields", () => {
  const result = rowContextPaths('{"data":[]}', "data");
  expect(result.candidates).toBe(0);
  expect(result.itemPaths).toEqual([]);
  expect(result.arrayPaths.map(({ path }) => path)).toEqual(["data"]);
});

test("invalid payloads retain an unavailable discovery state", () => {
  expect(rowContextPaths("{", "data").sourceState).toBe("unavailable");
  expect(rowContextPaths("{", "data").error).toBeTruthy();
});

test("empty arrays remain selectable but do not invent item fields", () => {
  const result = rowContextPaths('{"data":[]}', "data");
  expect(result.candidates).toBe(0);
  expect(result.itemPaths).toEqual([]);
  expect(result.arrayPaths.map(({ path }) => path)).toEqual(["data"]);
});

test("invalid payloads and non-array selections retain event discovery without item fields", () => {
  expect(rowContextPaths("{", "data").error).toBeTruthy();
  const nonArray = rowContextPaths('{"data":{"value":5}}', "data");
  expect(nonArray.itemPaths).toEqual([]);
  expect(nonArray.candidates).toBe(0);
});
