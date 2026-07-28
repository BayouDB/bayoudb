import { expect, test } from "bun:test";

import { GET } from "./route";

test("definition activity authenticates before ClickHouse access and remains private", async () => {
  const previous = process.env.CLICKHOUSE_URL;
  process.env.CLICKHOUSE_URL = "http://127.0.0.1:1";
  try {
    const response = await GET(
      new Request("http://localhost/api/control/definitions/not-a-uuid/activity"),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  } finally {
    if (previous === undefined) delete process.env.CLICKHOUSE_URL;
    else process.env.CLICKHOUSE_URL = previous;
  }
});
