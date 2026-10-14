import { describe, expect, test } from "bun:test";

import { parseDefinitionDraft } from "../definitions/draft";
import { evaluateBaseMetricExpression } from "../definitions/preview";
import { previewDefinition, type ResolvedDefinitionDraft } from "./preview";

const draft: ResolvedDefinitionDraft = {
  namespaceId: "00000000-0000-4000-8000-000000000001",
  name: "checkout",
  enabled: false,
  descriptors: [],
  valueExpression: "payload.amount",
  filterExpression: "payload.accepted == true",
  valueType: "numeric",
  rowSource: { kind: "event" },
  granularitySeconds: 30,
  labels: [{ name: "region", path: "payload.region", source: "event" }],
  timestampSource: { kind: "field", path: "timestamp", encoding: "epochMillis", onFailure: "rejectOutput" },
};

const arrayDraft: ResolvedDefinitionDraft = {
  ...draft,
  filterExpression: "eventName == 'checkout'",
  valueExpression: "item.value",
  rowSource: { kind: "array", expression: "data" },
  labels: [
    { name: "appName", path: "appName", source: "event" },
    { name: "region", path: "region", source: "item" },
  ],
  timestampSource: { kind: "field", path: "timestamp", encoding: "epochMillis", onFailure: "rejectOutput" },
};

describe("pasted-event extraction preview", () => {
  test("preserves a decimal and reports ordered labels, filter, timestamp, and bucket", () => {
    const result = previewDefinition(draft, '{"payload":{"amount":42.5,"accepted":true,"region":"us"},"timestamp":61001}', 100);
    expect(result).toEqual({
      diagnostics: [],
      filter: { outcome: "passed" },
      rowSource: { kind: "event", candidates: 1 },
      summary: { emitted: 1, missed: 0, failed: 0 },
      items: [{
        itemIndex: null,
        outcome: "emitted",
        value: { type: "numeric", value: "42.5" },
        labels: [{ name: "region", value: "us" }],
      }],
      timestamp: { resolvedUnixSeconds: 61, bucketUnixSeconds: 60, granularitySeconds: 30, source: "field" },
      truncated: false,
    });
  });

  test("canonicalizes numeric labels like the runtime label renderer", () => {
    const result = previewDefinition({
      ...draft,
      filterExpression: "",
      labels: [
        { name: "ratio", path: "ratio", source: "event" },
        { name: "zero", path: "zero", source: "event" },
      ],
    }, '{"payload":{"amount":1},"ratio":42.5000,"zero":-0.00,"timestamp":61001}');
    expect(result.items[0]).toMatchObject({
      outcome: "emitted",
      labels: [
        { name: "ratio", value: "42.5" },
        { name: "zero", value: "0" },
      ],
    });
  });

  test("floors fractional epoch seconds before bucketing", () => {
    const result = previewDefinition({
      ...draft,
      filterExpression: "",
      timestampSource: { kind: "field", path: "timestamp", encoding: "epochSeconds", onFailure: "rejectOutput" },
    }, '{"payload":{"amount":1,"region":"us"},"timestamp":42.9}');
    expect(result.timestamp).toMatchObject({ resolvedUnixSeconds: 42, bucketUnixSeconds: 30, source: "field" });
  });

  test("reports a false filter as skipped without inspecting the row source", () => {
    const result = previewDefinition({ ...arrayDraft, filterExpression: "eventName == 'other'" }, '{"eventName":"checkout","data":"not-an-array","timestamp":61001}');
    expect(result).toMatchObject({ filter: { outcome: "skipped" }, rowSource: { candidates: 0 }, summary: { emitted: 0, missed: 0, failed: 0 }, items: [] });
  });

  test("empty filters pass and string values retain their type", () => {
    const result = previewDefinition({ ...draft, filterExpression: "", valueExpression: "payload.region", valueType: "string" }, '{"payload":{"region":"us"},"timestamp":61001}');
    expect(result.filter.outcome).toBe("passed");
    expect(result.items[0]).toMatchObject({ outcome: "emitted", value: { type: "string", value: "us" } });
  });

  test("rejects malformed, non-object, unsafe, and missing-value events with stable codes", () => {
    expect(previewDefinition(draft, "{").failure?.code).toBe("event_not_json");
    expect(previewDefinition(draft, "[]").failure?.code).toBe("event_must_be_object");
    expect(previewDefinition(draft, '{"payload":{"amount":9007199254740993}}').failure?.code).toBe("numeric_out_of_range");
    const missing = previewDefinition({ ...draft, filterExpression: "" }, '{"payload":{"region":"us"},"timestamp":61001}');
    expect(missing.items[0]).toMatchObject({ outcome: "missed", failure: { code: "value_missing" } });
    expect(missing.summary).toEqual({ emitted: 0, missed: 1, failed: 0 });
  });

  test("matches ingestion's strict RFC3339 timestamp parsing", () => {
    const isoDraft: ResolvedDefinitionDraft = {
      ...draft,
      filterExpression: "",
      timestampSource: { kind: "field", path: "timestamp", encoding: "iso8601", onFailure: "rejectOutput" },
    };
    const valid = previewDefinition(isoDraft, '{"payload":{"amount":1,"region":"us"},"timestamp":"2024-02-29T01:02:03+01:00"}');
    expect(valid.timestamp?.resolvedUnixSeconds).toBe(1709164923);

    const normalizedByDateParse = previewDefinition(isoDraft, '{"payload":{"amount":1,"region":"us"},"timestamp":"2023-02-30T00:00:00Z"}');
    expect(normalizedByDateParse.failure?.code).toBe("timestamp_extraction_failed");
  });

  test("applies timestamp fallback diagnostics", () => {
    const fallback = previewDefinition({ ...draft, filterExpression: "", timestampSource: { kind: "field", path: "missing", encoding: "iso8601", onFailure: "wallClockFallback" } }, '{"payload":{"amount":1,"region":"us"}}', 95);
    expect(fallback.timestamp).toMatchObject({ resolvedUnixSeconds: 95, bucketUnixSeconds: 90, source: "wallClockFallback" });
    const rejected = previewDefinition({ ...draft, filterExpression: "" }, '{"payload":{"amount":1,"region":"us"}}', 95);
    expect(rejected.failure?.code).toBe("timestamp_extraction_failed");
  });

  test("emits ordered array items with copied event labels and item labels", () => {
    const result = previewDefinition(arrayDraft, '{"eventName":"checkout","appName":"foo","data":[{"region":"A","value":5},{"region":"B","value":12}],"timestamp":61001}', 100);
    expect(result.summary).toEqual({ emitted: 2, missed: 0, failed: 0 });
    expect(result.rowSource).toEqual({ kind: "array", expression: "data", candidates: 2 });
    expect(result.items).toEqual([
      { itemIndex: 0, outcome: "emitted", value: { type: "numeric", value: "5" }, labels: [{ name: "appName", value: "foo" }, { name: "region", value: "A" }] },
      { itemIndex: 1, outcome: "emitted", value: { type: "numeric", value: "12" }, labels: [{ name: "appName", value: "foo" }, { name: "region", value: "B" }] },
    ]);
    expect(result.timestamp).toEqual({ resolvedUnixSeconds: 61, bucketUnixSeconds: 60, granularitySeconds: 30, source: "field" });
  });

  test("reuses shared event labels while preserving declared row-label order", () => {
    const result = previewDefinition(
      {
        ...arrayDraft,
        filterExpression: "",
        labels: [
          { name: "region", path: "region", source: "item" },
          { name: "appName", path: "appName", source: "event" },
        ],
      },
      '{"appName":"foo","data":[{"region":"A","value":5},{"region":"B","value":12}],"timestamp":61001}',
      100,
    );
    expect(result.items.map((row) => row.outcome === "emitted" ? row.labels : null)).toEqual([
      [{ name: "region", value: "A" }, { name: "appName", value: "foo" }],
      [{ name: "region", value: "B" }, { name: "appName", value: "foo" }],
    ]);
  });

  test("keeps valid siblings when array values or items fail independently", () => {
    const result = previewDefinition({ ...arrayDraft, filterExpression: "" }, '{"appName":"foo","data":[{"region":"A","value":5},{"region":"B"},null,{"value":"bad"}],"timestamp":61001}');
    expect(result.summary).toEqual({ emitted: 1, missed: 1, failed: 2 });
    expect(result.items.map((row) => row.outcome)).toEqual(["emitted", "missed", "failed", "failed"]);
    expect(result.items[1]).toMatchObject({ itemIndex: 1, failure: { code: "value_missing" } });
    expect(result.items[2]).toMatchObject({ itemIndex: 2, failure: { code: "array_item_not_object" } });
    expect(result.items[3]).toMatchObject({ itemIndex: 3, failure: { code: "value_not_numeric" } });
  });

  test("handles empty, missing, non-array, and over-limit sources without partial rows", () => {
    const empty = previewDefinition(arrayDraft, '{"data":[],"timestamp":61001}');
    expect(empty).toMatchObject({ rowSource: { candidates: 0 }, summary: { emitted: 0, missed: 0, failed: 0 }, items: [], truncated: false });
    const tooMany = Array.from({ length: 1_025 }, () => ({ value: 1 }));
    const cases = [
      { event: '{"timestamp":61001}', code: "array_source_missing", candidates: 0, summary: { emitted: 0, missed: 1, failed: 0 } },
      { event: '{"data":null,"timestamp":61001}', code: "array_source_missing", candidates: 0, summary: { emitted: 0, missed: 1, failed: 0 } },
      { event: '{"data":{},"timestamp":61001}', code: "array_source_not_array", candidates: 0, summary: { emitted: 0, missed: 0, failed: 1 } },
      { event: JSON.stringify({ data: tooMany, timestamp: 61001 }), code: "array_items_limit_exceeded", candidates: 1_025, summary: { emitted: 0, missed: 0, failed: 1 } },
    ] as const;
    for (const scenario of cases) {
      const result = previewDefinition({ ...arrayDraft, filterExpression: "" }, scenario.event);
      expect(result.failure?.code).toBe(scenario.code);
      expect(result.rowSource.candidates).toBe(scenario.candidates);
      expect(result.summary).toEqual(scenario.summary);
      expect(result.items).toEqual([]);
      expect(result.truncated).toBe(false);
    }
  });
  test("keeps a valid sibling when one item label is missing", () => {
    const result = previewDefinition({ ...arrayDraft, filterExpression: "" }, '{"appName":"foo","data":[{"value":5},{"region":"B","value":12}],"timestamp":61001}');
    expect(result.summary).toEqual({ emitted: 1, missed: 0, failed: 1 });
    expect(result.items[0]).toMatchObject({ itemIndex: 0, outcome: "failed", failure: { code: "label_extraction_failed" } });
    expect(result.items[1]).toMatchObject({ itemIndex: 1, outcome: "emitted" });
  });

  test("keeps event and item roots isolated for every array item", () => {
    const result = previewDefinition(
      { ...arrayDraft, filterExpression: "", valueExpression: "item.value + event.item.value" },
      '{"item":{"value":100},"appName":"foo","data":[{"region":"A","value":5},{"region":"B","value":12}],"timestamp":61001}',
    );
    expect(result.items.map((row) => row.outcome === "emitted" ? row.value.value : null)).toEqual(["105", "112"]);
  });


  test("truncates returned outcomes while retaining full summary counts", () => {
    const data = Array.from({ length: 101 }, (_, value) => ({ region: "A", value }));
    const result = previewDefinition({ ...arrayDraft, filterExpression: "" }, JSON.stringify({ appName: "foo", data, timestamp: 61001 }));
    expect(result.items).toHaveLength(100);
    expect(result.truncated).toBe(true);
    expect(result.summary).toEqual({ emitted: 101, missed: 0, failed: 0 });
  });
  test("validates row-source expression shapes, static label paths, and label scopes at API boundaries", () => {
    const baseWireDraft = {
      namespaceId: "00000000-0000-4000-8000-000000000001",
      name: "checkout",
      description: null,
      enabled: true,
      descriptors: [],
      valueExpression: "item.value",
      filterExpression: null,
      valueType: "numeric",
      granularitySeconds: 30,
      labels: [{ name: "region", path: "$.region", source: "item" }],
      timestampSource: null,
    };
    const parsed = parseDefinitionDraft({
      ...baseWireDraft,
      rowSource: { kind: "array", expression: " data " },
    });
    expect(parsed.rowSource).toEqual({ kind: "array", expression: "data" });
    expect(parsed.labels).toEqual([{ name: "region", path: "region", source: "item" }]);
    expect(() => parseDefinitionDraft({
      ...baseWireDraft,
      rowSource: { kind: "array", expression: "" },
    })).toThrow("Request validation failed");
    expect(() => parseDefinitionDraft({
      ...baseWireDraft,
      rowSource: { kind: "event" },
      labels: [{ name: "region", path: "region", source: "item" }],
    })).toThrow("Request validation failed");

    expect(previewDefinition({
      ...draft,
      labels: [{ name: "region", path: "region", source: "item" }],
    }, '{"region":"us","payload":{"amount":1}}').failure).toMatchObject({
      code: "label_extraction_failed",
      message: "Item-scoped labels require an array row source.",
    });
    expect(() => evaluateBaseMetricExpression({
      expression: "true",
      eventJson: "{}",
      section: "filter",
      rowSource: {},
    })).toThrow("Request validation failed");
    expect(() => evaluateBaseMetricExpression({
      expression: "true",
      eventJson: "{}",
      section: "filter",
      rowSource: { kind: "array", expression: "" },
    })).toThrow("Request validation failed");
  });
});
