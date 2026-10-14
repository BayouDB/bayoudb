import { expect, test } from "bun:test";
import fixtures from "../../../../fixtures/extraction/array-source-expressions.json";
import { previewDefinition } from "./preview";
import { evaluateZenReadout } from "./evaluate";
import { parseDefinitionDraft } from "../definitions/draft";
import { assertValidZenExpressions } from "./adapter";

for (const fixture of fixtures) test(`array source parity: ${fixture.name}`, () => {
  const eventJson = fixture.repeatItems ? JSON.stringify({ results: Array.from({length: fixture.repeatItems}, () => ({score:42.5})) }) : fixture.eventJson;
  const draft = {
    namespaceId: "00000000-0000-4000-8000-000000000001",
    name: "winners", enabled: false, descriptors: [], valueExpression: fixture.valueExpression,
    filterExpression: fixture.filterExpression ?? null, valueType: "numeric" as const,
    rowSource: {kind: "array" as const, expression: fixture.sourceExpression},
    granularitySeconds: 30, labels: (fixture.labels ?? []) as {name:string;path:string;source:"event"|"item"}[],
    timestampSource: {kind: "wallClock" as const},
  };
  const preview = previewDefinition(draft, eventJson);
  expect(preview.items.flatMap(row => row.outcome === "emitted" ? [row.value.value] : [])).toEqual(fixture.values);
  if (fixture.failure) expect(String(preview.failure?.code)).toBe(fixture.failure);
  else expect(preview.failure).toBeUndefined();
  if (fixture.failedItems) expect(preview.summary.failed).toBe(fixture.failedItems);
  if (fixture.filtered) expect(preview.filter.outcome).toBe("skipped");
  if (fixture.expectedLabels) expect(preview.items.flatMap(row => row.outcome === "emitted" ? [Object.fromEntries(row.labels.map(label => [label.name,label.value]))] : [])).toEqual(fixture.expectedLabels);
});

test("computed discovery describes selected and transformed items, not the original input", () => {
  const result = evaluateZenReadout("map(filter(results, #.won), {scaled: #.score / 10, nested: {name: #.name}})",
    '{"results":[{"won":true,"score":425,"name":"Ada"},{"won":false,"loser_only":true}]}', "rowSource");
  expect(result).toMatchObject({outcome:"value",kind:"array",discovery:{candidates:1,itemObjects:1}});
  if (result.outcome !== "value") throw new Error("expected selected items");
  expect(result.discovery?.itemPaths.map(field => field.path).sort()).toEqual(["item.nested","item.nested.name","item.scaled"]);
  expect(result.discovery?.itemPaths.find(field => field.path === "item.scaled")).toMatchObject({kind:"number",examples:["42.5"]});
});

test("source-editor readouts use the same original-event alias as extraction", () => {
  const result = evaluateZenReadout('$event["match-results"]', '{"match-results":[{"score":42.5}]}', "rowSource");
  expect(result).toMatchObject({outcome:"value",kind:"array",discovery:{candidates:1,itemObjects:1}});
  if (result.outcome !== "value") throw new Error("expected selected items");
  expect(result.discovery?.itemPaths.map(field=>field.path)).toEqual(["item.score"]);
  expect(evaluateZenReadout("42.5","{}","rowSource")).toMatchObject({outcome:"value",kind:"number",text:"42.5"});
});

test("array-source syntax is validated before save and legacy path bodies are rejected", () => {
  expect(() => assertValidZenExpressions("1", null, "filter(")).toThrow("Request validation failed");
  expect(() => parseDefinitionDraft({name:"wins",namespaceId:"00000000-0000-4000-8000-000000000001",enabled:false,valueType:"numeric",granularitySeconds:30,descriptors:[],valueExpression:"1",rowSource:{kind:"array",path:"results"},labels:[],timestampSource:null})).toThrow("Request validation failed");
});
