import { expect, test } from "bun:test";
import { GET } from "./route";

test("overview authenticates before parsing metric IDs and never caches responses", async () => {
  const response = await GET(new Request("http://localhost/api/control/overview?metricId=not-a-uuid"));
  expect(response.status).toBe(401);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});
