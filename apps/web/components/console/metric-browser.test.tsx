import { describe, expect, test } from "bun:test";

import { metricBrowserUrl } from "./api";
import { previewRequest } from "./metric-browser";

const NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09700";
const DEFINITION_ID = "018f47a8-20cf-7af7-8f14-4fe57df09701";
const NOW = Date.parse("2026-08-03T12:00:00.000Z");

describe("metric browser URL", () => {
  test("omits kind for the combined catalog and preserves optional state", () => {
    expect(metricBrowserUrl({
      namespaceId: NAMESPACE_ID,
      kind: "all",
      q: "error rate",
      selected: DEFINITION_ID,
    })).toBe(`/metrics?namespace=${NAMESPACE_ID}&q=error+rate&selected=${DEFINITION_ID}`);
  });

  test.each([
    ["metrics", `/metrics?namespace=${NAMESPACE_ID}&kind=metrics`],
    ["derived", `/metrics?namespace=${NAMESPACE_ID}&kind=derived`],
  ] as const)("serializes the %s filter exactly once", (kind, expected) => {
    expect(metricBrowserUrl({ namespaceId: NAMESPACE_ID, kind })).toBe(expected);
  });
});

describe("metric browser preview request", () => {
  test("scopes a numeric base preview to the selected namespace", () => {
    expect(previewRequest({
      namespaceId: NAMESPACE_ID,
      sourceKind: "metric",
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

  test("uses the only legal aggregate for string metrics and preserves derived sources", () => {
    expect(previewRequest({
      namespaceId: NAMESPACE_ID,
      sourceKind: "metric",
      definitionId: DEFINITION_ID,
      bucketSeconds: 60,
      valueType: "string",
      now: NOW,
    }).source).toMatchObject({ aggregation: { kind: "approx_distinct" } });

    expect(previewRequest({
      namespaceId: NAMESPACE_ID,
      sourceKind: "derived_metric",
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
