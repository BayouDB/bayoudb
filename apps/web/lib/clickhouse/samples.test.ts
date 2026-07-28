import { describe, expect, test } from "bun:test";
import { MAX_SAMPLE_RESPONSE_BYTES, querySamplesUsing } from "./samples";

const connection = {
  url: "http://clickhouse.internal:8123",
  database: "bayou_test",
  username: "reader",
  password: "secret",
};
const scopeId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";

function row(id: string, payload: string, candidateCount?: number) {
  return JSON.stringify({
    sampled_at: "2027-01-15T08:00:00.000Z",
    sample_id: id,
    payload_base64: Buffer.from(payload).toString("base64"),
    expires_at: "2027-01-16T08:00:00.000Z",
    ...(candidateCount === undefined ? {} : { candidate_count: String(candidateCount) }),
  });
}

describe("sample reads", () => {
  test("parameterizes scope, bounds limit, and returns a deterministic cursor", async () => {
    let request: { url: URL; init?: RequestInit } | undefined;
    const fetcher = async (input: URL | RequestInfo, init?: RequestInit) => {
      request = { url: new URL(String(input)), init };
      return new Response(row("018f47a8-20cf-7af7-8f14-4fe57df0987b", '{"n":49.5}'));
    };
    const page = await querySamplesUsing(fetcher, connection, "descriptor", scopeId, 1);
    expect(Buffer.from(page.samples[0]!.payloadBase64, "base64").toString()).toBe('{"n":49.5}');
    expect(request?.url.searchParams.has("param_scope_id")).toBeFalse();
    const form = request?.init?.body as FormData;
    expect(form.get("param_scope_id")).toBe(scopeId);
    expect(form.get("param_limit")).toBe("2");
    expect(form.get("query")).toContain("sample_scope_id = {scope_id:UUID}");
    expect(form.get("query")).toContain("base64Encode(payload)");
    expect(form.get("query")).not.toContain(scopeId);
    expect(request?.init?.cache).toBe("no-store");
    await expect(querySamplesUsing(fetcher, connection, "descriptor", scopeId, 101)).rejects.toThrow("Request validation failed");
  });

  test("a one MiB control-character payload is never omitted across bounded pages", async () => {
    const payload = "\u0000".repeat(1024 * 1024);
    const firstId = "018f47a8-20cf-7af7-8f14-4fe57df0987b";
    const secondId = "018f47a8-20cf-7af7-8f14-4fe57df0987c";
    const fetcher = async (_input: URL | RequestInfo, init?: RequestInit) => {
      const form = init?.body as FormData;
      return new Response(form.has("param_cursor_id")
        ? row(secondId, payload, 1)
        : row(firstId, payload, 2));
    };

    const first = await querySamplesUsing(fetcher, connection, "unmatched", scopeId, 2);
    expect(first.samples).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(MAX_SAMPLE_RESPONSE_BYTES);
    expect(Buffer.from(first.samples[0]!.payloadBase64, "base64").toString()).toBe(payload);

    const second = await querySamplesUsing(fetcher, connection, "unmatched", scopeId, 2, first.nextCursor);
    expect(second.samples.map(({ sampleId }) => sampleId)).toEqual([secondId]);
    expect(second.nextCursor).toBeNull();
    expect(Buffer.from(second.samples[0]!.payloadBase64, "base64").toString()).toBe(payload);
  });

  test("an individually unencodable row is explicit and does not advance the cursor", async () => {
    const oversized = JSON.stringify({
      sampled_at: "2027-01-15T08:00:00.000Z",
      sample_id: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
      payload_base64: "A".repeat(MAX_SAMPLE_RESPONSE_BYTES),
      expires_at: "2027-01-16T08:00:00.000Z",
      candidate_count: "2",
    });
    const page = await querySamplesUsing(async () => new Response(oversized), connection, "descriptor", scopeId);
    expect(page.samples).toEqual([]);
    expect(page.nextCursor).toBeNull();
    expect(page.oversizedSample?.sampleId).toBe("018f47a8-20cf-7af7-8f14-4fe57df0987b");
  });
});
