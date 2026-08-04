import { describe, expect, test } from "bun:test";

import { previewRequest } from "./metric-browser";

const NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09700";
const DEFINITION_ID = "018f47a8-20cf-7af7-8f14-4fe57df09701";
const NOW = Date.parse("2026-08-03T12:00:00.000Z");

describe("metric browser preview request", () => {
  test("scopes a numeric base preview to the selected namespace", () => {
    expect(previewRequest({
      namespaceId: NAMESPACE_ID,
      tab: "metrics",
      definitionId: DEFINITION_ID,
      bucketSeconds: 30,
      valueType: "numeric",
      now: NOW,
    })).toEqual({
      namespaceId: NAMESPACE_ID,
      source: {
        kind: "metric",
        definitionId: DEFINITION_ID,
        version: { mode: "current" },
        aggregation: { kind: "sum" },
      },
      from: "2026-08-03T11:00:00.000Z",
      to: "2026-08-03T12:00:00.000Z",
      bucketSeconds: 30,
      groupBy: [],
      filters: [],
      seriesLimit: 5,
      pointLimit: 1000,
      excludeInProgress: true,
    });
  });

  test("uses the only legal aggregate for string metrics and derived sources", () => {
    expect(previewRequest({
      namespaceId: NAMESPACE_ID,
      tab: "metrics",
      definitionId: DEFINITION_ID,
      bucketSeconds: 60,
      valueType: "string",
      now: NOW,
    }).source).toMatchObject({ aggregation: { kind: "approx_distinct" } });

    expect(previewRequest({
      namespaceId: NAMESPACE_ID,
      tab: "derived",
      definitionId: DEFINITION_ID,
      bucketSeconds: 60,
      valueType: "numeric",
      now: NOW,
    }).source).toEqual({
      kind: "derived_metric",
      definitionId: DEFINITION_ID,
      version: { mode: "current" },
    });
  });
});
