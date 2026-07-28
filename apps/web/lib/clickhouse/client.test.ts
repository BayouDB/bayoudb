import { describe, expect, test } from "bun:test";

import { clickHouseConnectionFromEnvironment, executeClickHouseQueryUsing } from "./client";

const connection = { url: "http://clickhouse.internal:8123", database: "db", username: "reader", password: "server-secret" };

describe("ClickHouse server transport", () => {
  test("keeps credentials in Basic auth, typed values in URL parameters, and disables redirects/cache", async () => {
    let captured: { url: URL; init?: RequestInit } | undefined;
    await executeClickHouseQueryUsing(async (input, init) => {
      captured = { url: new URL(String(input)), init };
      return new Response("ok");
    }, connection, "SELECT {id:UUID}", { id: { type: "UUID", value: "018f47a8-20cf-7af7-8f14-4fe57df0987a" } });
    expect(captured?.url.toString()).not.toContain("server-secret");
    expect(captured?.init?.headers).toHaveProperty("authorization");
    expect(captured?.init?.redirect).toBe("error");
    expect(captured?.init?.cache).toBe("no-store");
    expect(captured?.init?.body).not.toContain("018f47a8");
  });

  test("sanitizes upstream bodies and enforces response bounds", async () => {
    await expect(executeClickHouseQueryUsing(async () => new Response("host=secret.internal password=no", { status: 500 }), connection, "SELECT 1"))
      .rejects.toThrow("Aggregate query service unavailable");
    await expect(executeClickHouseQueryUsing(async () => new Response("abcdef"), connection, "SELECT 1", {}, 3))
      .rejects.toThrow("Aggregate query service unavailable");
  });

  test("reads an empty CLICKHOUSE_URL as unset, the way .env.example documents it", () => {
    const previous = process.env.CLICKHOUSE_URL;
    try {
      process.env.CLICKHOUSE_URL = "";
      expect(clickHouseConnectionFromEnvironment().url).toBe("http://127.0.0.1:8123");
      process.env.CLICKHOUSE_URL = "https://clickhouse.example.com";
      expect(clickHouseConnectionFromEnvironment().url).toBe("https://clickhouse.example.com");
    } finally {
      if (previous === undefined) delete process.env.CLICKHOUSE_URL; else process.env.CLICKHOUSE_URL = previous;
    }
  });
});
