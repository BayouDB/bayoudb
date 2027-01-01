import { UpstreamLimitError } from "../errors/application-error";
import { describe, expect, test } from "bun:test";

import {
  DERIVED_CLICKHOUSE_BUDGET,
  executeClickHouseQueryUsing,
} from "./client";

const connection = { url: "http://clickhouse.internal:8123", database: "db", username: "reader", password: "server-secret" };

describe("ClickHouse server transport", () => {
  test("keeps credentials and typed values out of the URL and disables redirects/cache", async () => {
    let captured: { url: URL; init?: RequestInit } | undefined;
    await executeClickHouseQueryUsing(async (input, init) => {
      captured = { url: new URL(String(input)), init };
      return new Response("ok");
    }, connection, "SELECT {id:UUID}, {pattern:String}", {
      id: { type: "UUID", value: "018f47a8-20cf-7af7-8f14-4fe57df0987a" },
      pattern: { type: "String", value: "\\%" },
    });
    expect(captured?.url.searchParams.get("database")).toBe("db");
    expect(captured?.url.searchParams.get("max_execution_time")).toBe("10");
    expect(captured?.url.toString()).not.toContain("server-secret");
    expect(captured?.url.toString()).not.toContain("018f47a8");
    expect(captured?.init?.headers).toHaveProperty("authorization");
    expect(captured?.init?.redirect).toBe("error");
    expect(captured?.init?.cache).toBe("no-store");
    const form = captured?.init?.body as FormData;
    expect(form.get("query")).toBe("SELECT {id:UUID}, {pattern:String}");
    expect(form.get("database")).toBeNull();
    expect(form.get("param_id")).toBe("018f47a8-20cf-7af7-8f14-4fe57df0987a");
    expect(form.get("param_pattern")).toBe("\\\\%");
  });

  test("defaults every caller to the 256 MiB base budget with half-budget spill and no join_use_nulls", async () => {
    let captured: URL | undefined;
    await executeClickHouseQueryUsing(async (input) => {
      captured = new URL(String(input));
      return new Response("ok");
    }, connection, "SELECT 1");
    expect(captured?.searchParams.get("max_memory_usage")).toBe(String(256 * 1024 * 1024));
    expect(captured?.searchParams.get("max_bytes_before_external_group_by")).toBe(String(128 * 1024 * 1024));
    expect(captured?.searchParams.get("max_bytes_before_external_sort")).toBe(String(128 * 1024 * 1024));
    expect(captured?.searchParams.get("join_use_nulls")).toBeNull();
  });

  test("the derived budget raises memory and turns on join_use_nulls without touching the timeout", async () => {
    let captured: URL | undefined;
    await executeClickHouseQueryUsing(
      async (input) => {
        captured = new URL(String(input));
        return new Response("ok");
      },
      connection,
      "SELECT 1",
      {},
      undefined,
      DERIVED_CLICKHOUSE_BUDGET,
    );
    expect(captured?.searchParams.get("max_memory_usage")).toBe(String(512 * 1024 * 1024));
    expect(captured?.searchParams.get("max_bytes_before_external_group_by")).toBe(String(256 * 1024 * 1024));
    expect(captured?.searchParams.get("max_bytes_before_external_sort")).toBe(String(256 * 1024 * 1024));
    // Missing must stay distinguishable from a matched numeric zero.
    expect(captured?.searchParams.get("join_use_nulls")).toBe("1");
    expect(captured?.searchParams.get("max_execution_time")).toBe("10");
  });

  test("passes an Array(...) parameter's pre-formatted literal through without re-escaping its backslashes", async () => {
    let captured: { init?: RequestInit } | undefined;
    await executeClickHouseQueryUsing(async (input, init) => {
      captured = { init };
      return new Response("ok");
    }, connection, "SELECT {patterns:Array(String)}", {
      // Already escaped for array-literal syntax by `arrayParameter` in lib/query/sql.ts:
      // one backslash in the source pattern becomes one escaped backslash pair here.
      patterns: { type: "Array(String)", value: "['\\\\%','us']" },
    });
    const form = captured?.init?.body as FormData;
    expect(form.get("param_patterns")).toBe("['\\\\%','us']");
  });

  test("sanitizes upstream bodies and enforces response bounds", async () => {
    await expect(executeClickHouseQueryUsing(async () => new Response("host=secret.internal password=no", { status: 500 }), connection, "SELECT 1"))
      .rejects.toThrow("Aggregate query service unavailable");
    await expect(executeClickHouseQueryUsing(async () => new Response("abcdef"), connection, "SELECT 1", {}, 3))
      .rejects.toThrow(UpstreamLimitError);
    await expect(executeClickHouseQueryUsing(async () => new Response("", { headers: { "content-length": "6" } }), connection, "SELECT 1", {}, 3))
      .rejects.toThrow(UpstreamLimitError);
  });

});

test("invalid UTF-8 cannot become a replacement character inside a series label", async () => {
  const read = (bytes: number[]) => executeClickHouseQueryUsing(async () =>
    new Response(Buffer.concat([Buffer.from('{"region":"'), Buffer.from(bytes), Buffer.from('"}')])), connection, "SELECT");
  await expect(read([0xff])).rejects.toThrow("Aggregate query service unavailable");
  expect(await read([0xef, 0xbf, 0xbd])).toBe('{"region":"�"}');
});
