import { describe, expect, test } from "bun:test";

// Preview only ever receives a draft whose inheritance the control plane has
// already resolved, so these fixtures construct that resolved shape directly.
import { previewDefinition, type ResolvedDefinitionDraft } from "./preview";

const draft: ResolvedDefinitionDraft = {
  namespaceId: "00000000-0000-4000-8000-000000000001",
  name: "checkout",
  enabled: false,
  descriptors: [],
  valueExpression: "payload.amount",
  filterExpression: "payload.accepted == true",
  valueType: "numeric",
  granularitySeconds: 30,
  labels: [{ name: "region", path: "payload.region" }],
  timestampSource: { kind: "field", path: "timestamp", encoding: "epochMillis", onFailure: "rejectOutput" },
};

describe("pasted-event extraction preview", () => {
  test("preserves a decimal and reports ordered labels, filter, timestamp, and bucket", () => {
    const result = previewDefinition(draft, '{"payload":{"amount":42.5,"accepted":true,"region":"us"},"timestamp":61001}', 100);
    expect(result).toEqual({
      diagnostics: [], filter: { outcome: "passed" },
      extraction: {
        value: { type: "numeric", value: "42.5" }, labels: [{ name: "region", value: "us" }],
        timestamp: { resolvedUnixSeconds: 61, bucketUnixSeconds: 60, granularitySeconds: 30, source: "field" },
      },
    });
  });

  test("reports a false filter as skipped without extracting", () => {
    expect(previewDefinition(draft, '{"payload":{"amount":42.5,"accepted":false,"region":"us"},"timestamp":61001}').filter.outcome).toBe("skipped");
  });

  test("empty filters pass and string values retain their type", () => {
    const result = previewDefinition({ ...draft, filterExpression: "", valueExpression: "payload.region", valueType: "string" }, '{"payload":{"region":"us"},"timestamp":61001}');
    expect(result.filter.outcome).toBe("passed");
    expect(result.extraction?.value).toEqual({ type: "string", value: "us" });
  });

  test("rejects malformed, non-object, unsafe, and missing-value events with stable codes", () => {
    expect(previewDefinition(draft, "{").failure?.code).toBe("event_not_json");
    expect(previewDefinition(draft, "[]").failure?.code).toBe("event_must_be_object");
    expect(previewDefinition(draft, '{"payload":{"amount":9007199254740993}}').failure?.code).toBe("numeric_out_of_range");
    expect(previewDefinition({ ...draft, filterExpression: "" }, '{"payload":{"region":"us"},"timestamp":61001}').failure?.code).toBe("value_missing");
  });

  test("matches ingestion's strict RFC3339 timestamp parsing", () => {
    const isoDraft: ResolvedDefinitionDraft = {
      ...draft,
      filterExpression: "",
      timestampSource: { kind: "field", path: "timestamp", encoding: "iso8601", onFailure: "rejectOutput" },
    };
    const valid = previewDefinition(isoDraft, '{"payload":{"amount":1,"region":"us"},"timestamp":"2024-02-29T01:02:03+01:00"}');
    expect(valid.extraction?.timestamp.resolvedUnixSeconds).toBe(1709164923);

    const normalizedByDateParse = previewDefinition(isoDraft, '{"payload":{"amount":1,"region":"us"},"timestamp":"2023-02-30T00:00:00Z"}');
    expect(normalizedByDateParse.failure?.code).toBe("timestamp_extraction_failed");
  });

  test("applies timestamp fallback diagnostics", () => {
    const fallback = previewDefinition({ ...draft, filterExpression: "", timestampSource: { kind: "field", path: "missing", encoding: "iso8601", onFailure: "wallClockFallback" } }, '{"payload":{"amount":1,"region":"us"}}', 95);
    expect(fallback.extraction?.timestamp).toMatchObject({ resolvedUnixSeconds: 95, bucketUnixSeconds: 90, source: "wallClockFallback" });
    const rejected = previewDefinition({ ...draft, filterExpression: "" }, '{"payload":{"amount":1,"region":"us"}}', 95);
    expect(rejected.failure?.code).toBe("timestamp_extraction_failed");
  });
});
