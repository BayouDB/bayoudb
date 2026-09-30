import { describe, expect, test } from "bun:test";

import {
  MAX_CATALOG_LIMIT,
  MAX_PAYLOAD_RESPONSE_BYTES,
  parseCatalogFilters,
  queryCatalogPayloadUsing,
  queryCatalogUsing,
} from "./catalog";

const connection = {
  url: "http://clickhouse.internal:8123",
  database: "bayou_test",
  username: "reader",
  password: "secret",
};
const scopeId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";

function entryRow(keyHash: string, keyValues: Record<string, string>, payloadBytes = 12) {
  return JSON.stringify({
    key_hash_text: keyHash,
    key_values: keyValues,
    last_seen_at_text: "2027-01-15T08:00:00.000Z",
    expires_at_text: "2027-01-16T08:00:00.000Z",
    payload_bytes_text: String(payloadBytes),
  });
}

function capture() {
  const seen: { url?: URL; init?: RequestInit; sql: string; form?: FormData } = { sql: "" };
  const respond = (body: string) => async (input: URL | RequestInfo, init?: RequestInit) => {
    const form = init?.body as FormData;
    seen.url = new URL(String(input));
    seen.init = init;
    seen.form = form;
    seen.sql = String(form.get("query"));
    return new Response(body);
  };
  return { seen, respond };
}

describe("catalog reads", () => {
  test("deduplicates with argMax rather than FINAL and parameterizes the scope", async () => {
    const { seen, respond } = capture();
    const page = await queryCatalogUsing(
      respond([
        entryRow("340282366920938463463374607431768211455", { eventName: '"checkout"', appName: '"web"' }, 18),
        entryRow("1", { eventName: '"refund"', appName: '"web"' }, 7),
      ].join("\n")),
      connection,
      "descriptor",
      scopeId,
      { limit: 2 }, "default",
    );

    expect(seen.sql).toContain("argMax(key_values, sampled_at)");
    expect(seen.sql).toContain("GROUP BY key_hash");
    expect(seen.sql).toContain("toString(key_hash) AS key_hash_text");
    expect(seen.sql).not.toContain("FINAL");
    // Aggregate aliases must not shadow the columns the WHERE clause filters, or
    // ClickHouse reads the WHERE as an aggregation and rejects the query.
    expect(seen.sql).toContain("argMax(expires_at, sampled_at) AS latest_expires_at");
    expect(seen.sql).not.toContain(scopeId);
    expect(seen.url?.searchParams.has("param_scope_id")).toBeFalse();
    expect(seen.form?.get("param_scope_id")).toBe(scopeId);
    expect(seen.form?.get("param_kind")).toBe("descriptor");
    // One row past the window is how `truncated` is answered without a second scan.
    expect(seen.form?.get("param_limit")).toBe("3");
    expect(seen.init?.cache).toBe("no-store");

    expect(page.entries.map(({ keyHash }) => keyHash)).toEqual(["340282366920938463463374607431768211455", "1"]);
    expect(page.entries[0]?.payloadBytes).toBe(18);
    expect(page.limit).toBe(2);
    expect(page.truncated).toBeFalse();
  });

  test("reports truncation from the extra row without returning it", async () => {
    const { respond } = capture();
    const page = await queryCatalogUsing(
      respond([entryRow("3", { eventName: '"a"' }), entryRow("2", { eventName: '"b"' })].join("\n")),
      connection,
      "unmatched",
      scopeId,
      { limit: 1 }, "default",
    );
    expect(page.entries.map(({ keyHash }) => keyHash)).toEqual(["3"]);
    expect(page.truncated).toBeTrue();
  });

  test("derives facets from the returned entries with deterministic ordering", async () => {
    const { respond } = capture();
    const page = await queryCatalogUsing(
      respond([
        entryRow("3", { eventName: '"checkout"', appName: '"web"' }),
        entryRow("2", { eventName: '"refund"', appName: '"web"' }),
        entryRow("1", { eventName: '"checkout"' }),
      ].join("\n")),
      connection,
      "descriptor",
      scopeId, {}, "default",
    );
    expect(page.facets).toEqual([
      { path: "appName", values: [{ value: '"web"', entries: 2 }] },
      {
        path: "eventName",
        values: [{ value: '"checkout"', entries: 2 }, { value: '"refund"', entries: 1 }],
      },
    ]);
  });

  test("bounds the limit and rejects one past the maximum", async () => {
    const { seen, respond } = capture();
    await queryCatalogUsing(respond(""), connection, "descriptor", scopeId, {}, "default");
    expect(seen.form?.get("param_limit")).toBe("51");
    await expect(queryCatalogUsing(respond(""), connection, "descriptor", scopeId, { limit: MAX_CATALOG_LIMIT + 1 }, "default"))
      .rejects.toThrow("Request validation failed");
    await expect(queryCatalogUsing(respond(""), connection, "descriptor", scopeId, { limit: 0 }, "default"))
      .rejects.toThrow("Request validation failed");
  });

  test("parameterizes every filter value and never inlines one into the SQL", async () => {
    const { seen, respond } = capture();
    await queryCatalogUsing(respond(""), connection, "descriptor", scopeId, {
      filters: [
        { path: "eventName", values: ['"checkout"', '"refund"'] },
        { path: "appName", values: ['"web"'] },
      ],
    }, "default");
    expect(seen.sql).toContain("HAVING latest_key_values[{f0p:String}] IN ({f0v0:String}, {f0v1:String})");
    expect(seen.sql).toContain("AND latest_key_values[{f1p:String}] IN ({f1v0:String})");
    expect(seen.sql).not.toContain("checkout");
    expect(seen.sql).not.toContain("web");
    expect(seen.form?.get("param_f0p")).toBe("eventName");
    expect(seen.form?.get("param_f0v0")).toBe('"checkout"');
    expect(seen.form?.get("param_f0v1")).toBe('"refund"');
    expect(seen.form?.get("param_f1v0")).toBe('"web"');
  });

  test("applies an opaque-page continuation as parameterized stable ordering", async () => {
    const { seen, respond } = capture();
    await queryCatalogUsing(respond(""), connection, "descriptor", scopeId, {
      after: {
        lastSeenAt: "2027-01-15T08:00:00.000Z",
        keyHash: "3",
      },
    }, "default");
    expect(seen.sql).toContain(
      "last_seen_at < {cursor_time:DateTime64(3, 'UTC')}",
    );
    expect(seen.sql).toContain("key_hash < {cursor_hash:UInt128}");
    expect(seen.sql).not.toContain("2027-01-15T08:00:00.000Z");
    expect(seen.form?.get("param_cursor_time")).toBe("2027-01-15T08:00:00.000Z");
    expect(seen.form?.get("param_cursor_hash")).toBe("3");
  });

  test("rejects malformed continuation coordinates before ClickHouse", async () => {
    const { respond } = capture();
    await expect(queryCatalogUsing(respond(""), connection, "descriptor", scopeId, {
      after: { lastSeenAt: "not-a-time", keyHash: "3" },
    }, "default")).rejects.toThrow("Request validation failed");
    await expect(queryCatalogUsing(respond(""), connection, "descriptor", scopeId, {
      after: { lastSeenAt: "2027-01-15T08:00:00.000Z", keyHash: "03" },
    }, "default")).rejects.toThrow("Request validation failed");
  });

  test("omits the HAVING clause entirely when nothing is filtered", async () => {
    const { seen, respond } = capture();
    await queryCatalogUsing(respond(""), connection, "descriptor", scopeId, {}, "default");
    expect(seen.sql).not.toContain("HAVING");
    expect(seen.sql).toContain("GROUP BY key_hash\n  ORDER BY last_seen_at DESC");
  });
});

describe("catalog filter parsing", () => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

  test("ORs repeats of one path and ANDs distinct paths", () => {
    expect(parseCatalogFilters([
      `eventName:${encode("checkout")}`,
      `eventName:${encode("refund")}`,
      `appName:${encode("web")}`,
    ])).toEqual([
      { path: "eventName", values: ['"checkout"', '"refund"'] },
      { path: "appName", values: ['"web"'] },
    ]);
  });

  test("splits on the last colon so a path may contain one", () => {
    expect(parseCatalogFilters([`urn:event:name:${encode("checkout")}`])).toEqual([
      { path: "urn:event:name", values: ['"checkout"'] },
    ]);
  });

  test("normalizes the $. prefix and treats $ as the root shape path", () => {
    expect(parseCatalogFilters([`$.payload.region:${encode("eu")}`])).toEqual([
      { path: "payload.region", values: ['"eu"'] },
    ]);
    expect(parseCatalogFilters([`$:${encode("string")}`])).toEqual([{ path: "", values: ['"string"'] }]);
    expect(parseCatalogFilters([`:${encode("string")}`])).toEqual([{ path: "", values: ['"string"'] }]);
  });

  test("keeps a filter value byte-exact instead of re-encoding it", () => {
    // Re-serializing through a JavaScript number would round this to
    // 9007199254740992 and silently select a different combination.
    expect(parseCatalogFilters([`amount:${Buffer.from("9007199254740993").toString("base64url")}`])).toEqual([
      { path: "amount", values: ["9007199254740993"] },
    ]);
    const quoted = Buffer.from(JSON.stringify('a"b')).toString("base64url");
    expect(parseCatalogFilters([`eventName:${quoted}`])).toEqual([{ path: "eventName", values: ['"a\\"b"'] }]);
  });

  test("deduplicates an identical repeat of the same path and value", () => {
    expect(parseCatalogFilters([`eventName:${encode("checkout")}`, `eventName:${encode("checkout")}`])).toEqual([
      { path: "eventName", values: ['"checkout"'] },
    ]);
  });

  test("rejects an unparseable filter rather than ignoring it", () => {
    expect(() => parseCatalogFilters(["eventName"])).toThrow("Request validation failed");
    expect(() => parseCatalogFilters(["eventName:not base64url"])).toThrow("Request validation failed");
    expect(() => parseCatalogFilters([`eventName:${Buffer.from("{not json").toString("base64url")}`]))
      .toThrow("Request validation failed");
    expect(() => parseCatalogFilters([`eventName:${encode({ nested: true })}`])).toThrow("Request validation failed");
    expect(() => parseCatalogFilters([`eventName:${encode(["array"])}`])).toThrow("Request validation failed");
    expect(() => parseCatalogFilters([`items[0]:${encode("x")}`])).toThrow("Request validation failed");
  });

  test("bounds the number of filter paths and total values", () => {
    const paths = Array.from({ length: 17 }, (_, index) => `path${index}:${encode("x")}`);
    expect(() => parseCatalogFilters(paths)).toThrow("Request validation failed");
    const values = Array.from({ length: 65 }, (_, index) => `eventName:${encode(`value${index}`)}`);
    expect(() => parseCatalogFilters(values)).toThrow("Request validation failed");
  });
});

describe("catalog payload reads", () => {
  function payloadRow(overrides: Record<string, unknown> = {}) {
    const payloadBase64 = Buffer.from('{"eventName":"checkout"}').toString("base64");
    return JSON.stringify({
      key_hash_text: "340282366920938463463374607431768211455",
      key_values: { eventName: '"checkout"' },
      sampled_at_text: "2027-01-15T08:00:00.000Z",
      expires_at_text: "2027-01-16T08:00:00.000Z",
      encoded_bytes_text: String(payloadBase64.length),
      payload_base64: payloadBase64,
      ...overrides,
    });
  }

  test("filters by a parameterized u128 and returns the newest payload", async () => {
    const { seen, respond } = capture();
    const result = await queryCatalogPayloadUsing(
      respond(payloadRow()),
      connection,
      "descriptor",
      scopeId,
      "340282366920938463463374607431768211455", "default",
    );
    expect(seen.sql).toContain("key_hash = toUInt128({key_hash:String})");
    expect(seen.sql).toContain("argMax(base64Encode(payload), sampled_at)");
    expect(seen.sql).not.toContain("FINAL");
    expect(seen.sql).not.toContain("340282366920938463463374607431768211455");
    expect(seen.form?.get("param_key_hash")).toBe("340282366920938463463374607431768211455");
    expect(seen.form?.get("param_max_encoded")).toBe(String(MAX_PAYLOAD_RESPONSE_BYTES));
    if ("oversized" in result) throw new Error("expected a servable payload");
    expect(result.keyHash).toBe("340282366920938463463374607431768211455");
    expect(result.keyValues).toEqual({ eventName: '"checkout"' });
    expect(result.sampledAt).toBe("2027-01-15T08:00:00.000Z");
    expect(Buffer.from(result.payloadBase64, "base64").toString()).toBe('{"eventName":"checkout"}');
  });

  test("rejects a hash that toUInt128 would silently wrap", async () => {
    const { respond } = capture();
    // 2^128 and above wrap to a different, valid-looking combination in SQL.
    for (const hash of ["340282366920938463463374607431768211456", "400000000000000000000000000000000000000"]) {
      await expect(queryCatalogPayloadUsing(respond(payloadRow()), connection, "descriptor", scopeId, hash, "default"))
        .rejects.toThrow("Request validation failed");
    }
    for (const malformed of ["", "-1", "0x10", "007", "1".repeat(40), "1 "]) {
      await expect(queryCatalogPayloadUsing(respond(payloadRow()), connection, "descriptor", scopeId, malformed, "default"))
        .rejects.toThrow("Request validation failed");
    }
    // The inclusive maximum stays addressable.
    const max = (BigInt(2) ** BigInt(128) - BigInt(1)).toString();
    await expect(queryCatalogPayloadUsing(respond(payloadRow()), connection, "descriptor", scopeId, max, "default"))
      .resolves.toBeDefined();
  });

  test("reports an oversized payload explicitly instead of truncating it", async () => {
    const { respond } = capture();
    const result = await queryCatalogPayloadUsing(
      respond(payloadRow({ encoded_bytes_text: String(MAX_PAYLOAD_RESPONSE_BYTES + 1), payload_base64: "" })),
      connection,
      "descriptor",
      scopeId,
      "1", "default",
    );
    expect(result).toEqual({
      oversized: {
        keyHash: "340282366920938463463374607431768211455",
        encodedBytes: MAX_PAYLOAD_RESPONSE_BYTES + 1,
      },
    });
  });

  test("keeps a served payload under the fully serialized response bound", async () => {
    const { respond } = capture();
    const base64 = "A".repeat(MAX_PAYLOAD_RESPONSE_BYTES - 16);
    const result = await queryCatalogPayloadUsing(
      respond(payloadRow({ encoded_bytes_text: String(base64.length), payload_base64: base64 })),
      connection,
      "descriptor",
      scopeId,
      "1", "default",
    );
    expect(result).toHaveProperty("oversized");
  });

  test("a missing combination is not found rather than an empty payload", async () => {
    const { respond } = capture();
    await expect(queryCatalogPayloadUsing(respond(""), connection, "descriptor", scopeId, "1", "default"))
      .rejects.toThrow("catalog entry not found");
  });
});
