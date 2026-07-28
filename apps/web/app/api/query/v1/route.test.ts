import { expect, test } from "bun:test";

import { POST } from "./route";

test("query route authenticates before parsing or reaching storage", async () => {
  const previousDb = process.env.DATABASE_URL;
  const previousClickHouse = process.env.CLICKHOUSE_URL;
  delete process.env.DATABASE_URL;
  process.env.CLICKHOUSE_URL = "http://127.0.0.1:1";
  try {
    const response = await POST(new Request("http://localhost/api/query/v1", { method: "POST", body: "not json" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  } finally {
    if (previousDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousDb;
    if (previousClickHouse === undefined) delete process.env.CLICKHOUSE_URL; else process.env.CLICKHOUSE_URL = previousClickHouse;
  }
});

test("revoked or malformed machine credentials fail closed before storage", async () => {
  const previous = process.env.BAYOU_QUERY_KEY_SHA256;
  process.env.BAYOU_QUERY_KEY_SHA256 = "";
  try {
    const response = await POST(new Request("http://localhost/api/query/v1", {
      method: "POST",
      headers: { authorization: `Bearer byq_${"A".repeat(43)}` },
      body: "{}",
    }));
    expect(response.status).toBe(401);
  } finally {
    if (previous === undefined) delete process.env.BAYOU_QUERY_KEY_SHA256; else process.env.BAYOU_QUERY_KEY_SHA256 = previous;
  }
});
