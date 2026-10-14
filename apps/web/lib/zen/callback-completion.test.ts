import { expect, test } from "bun:test";
import { callbackFields, completionSpan } from "./language";
import { metricExpressionFields } from "../ui/metric-examples";
import { expressionPayloadPaths, payloadPaths } from "../ui/payload-paths";

const json = JSON.stringify({
  results: [
    { won: true, score: 42.5, stats: { rank: 1 }, players: [{ name: "Ada", won: false }] },
    { won: false, platform: "web", players: [{ rating: 2.5 }] },
  ],
  other: [{ unrelated: true }],
});
const fields = expressionPayloadPaths(json);
function suggestions(source: string, cursor = source.length) {
  return callbackFields(source, cursor, fields).map((field) => field.path);
}

test("incomplete callback completion preserves # and offers observed item fields", () => {
  const source = "filter(results, #.) + 10";
  const cursor = source.indexOf("#.") + 2;
  expect(completionSpan(source, cursor)).toEqual({ from: cursor - 2, to: cursor, text: "#." });
  expect(suggestions(source, cursor)).toContain("#.won");
  expect(suggestions(source, cursor)).toContain("#.stats.rank");
  expect(suggestions(source, cursor)).toContain("#.platform");
  expect(suggestions(source, cursor)).not.toContain("#.unrelated");
  expect(callbackFields(source, cursor, fields).find((field) => field.path === "#.score")).toMatchObject({ kind: "number", preview: "42.5" });
});

test("nested callbacks resolve # against the inner source, including outer item arrays", () => {
  expect(suggestions("map(results, filter(#.players, #.")).toEqual(expect.arrayContaining(["#.name", "#.won", "#.rating"]));
  expect(suggestions("map(results, filter(other, #.")).toEqual(["#.unrelated"]);
  expect(suggestions("map(results, filter(unknown, #.")).toEqual([]);
  expect(suggestions("map(results, filter(map(other, #), #.")).toEqual([]);
  expect(suggestions("count(results, #.")).toContain("#.won");
  expect(suggestions("filter(results, len(#.")).toContain("#.won");
  expect(suggestions("filter(res")).toEqual([]);
  expect(suggestions("#.")).toEqual([]);
});

test("completion replaces only the callback path around the cursor", () => {
  const source = "filter(results, #.wo == true)";
  const cursor = source.indexOf("#.wo") + 3;
  const span = completionSpan(source, cursor);
  expect(source.slice(0, span.from) + "#.won" + source.slice(span.to)).toBe("filter(results, #.won == true)");
});

test("callback fields are a union across attached examples without polluting static path pickers", () => {
  const examples = [
    { id: "a", json, source: "Pasted" },
    { id: "b", json: '{"results":[{"extra":true}]}', source: "Pasted" },
  ];
  const union = metricExpressionFields(examples, "a");
  expect(callbackFields("filter(results, #.", 18, union).map((f) => f.path)).toContain("#.extra");
  const context = metricExpressionFields(examples, "a", "results");
  expect(callbackFields("filter(event.results, #.", 24, context).map((f) => f.path)).toContain("#.won");
  const nested = "filter(item.players, #.";
  expect(callbackFields(nested, nested.length, context).map((f) => f.path)).toContain("#.rating");
  expect(payloadPaths(json).paths.map((field) => field.path)).toEqual(["results", "other"]);
});

test("discovery remains bounded and does not invent fields for empty arrays or scalar items", () => {
  const large = JSON.stringify({ results: Array.from({ length: 1025 }, (_, i) => i === 1024 ? { omitted: true } : { won: true }) });
  expect(expressionPayloadPaths(large)[0]?.arrayItemFields?.map((field) => field.path)).toEqual(["won"]);
  expect(expressionPayloadPaths('{"results":[1,null,"x"]}')[0]?.arrayItemFields).toEqual([]);
  expect(expressionPayloadPaths('{"results":[]}')[0]?.arrayItemFields).toEqual([]);
});
