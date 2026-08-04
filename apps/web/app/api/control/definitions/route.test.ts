import { expect, test } from "bun:test";

import { GET, POST } from "./route";

const NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09800";

test("definition collection authenticates before required namespace validation or storage", async () => {
  const previous = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const missing = await GET(new Request("http://localhost/api/control/definitions"));
    const malformed = await GET(new Request("http://localhost/api/control/definitions?namespaceId=default&history=true"));
    const scoped = await GET(new Request(`http://localhost/api/control/definitions?namespaceId=${NAMESPACE_ID}&history=true`));
    const create = await POST(new Request("http://localhost/api/control/definitions", {
      method: "POST",
      body: JSON.stringify({ namespaceId: NAMESPACE_ID }),
    }));
    for (const response of [missing, malformed, scoped, create]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
