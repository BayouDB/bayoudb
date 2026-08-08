import { expect, test } from "bun:test";

import { GET, POST, POSTUsing } from "./route";

const NAMESPACE_ID = "e0000000-0000-4000-8000-000000000001";

function draft(name: string) {
  return {
    namespaceId: NAMESPACE_ID,
    name,
    description: null,
    enabled: false,
    descriptors: [],
    valueExpression: "1",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 5,
    rowSource: { kind: "event" },
    labels: [],
    timestampSource: { kind: "wallClock" },
  };
}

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

test("authorized definition creates reject noncanonical names as structured fields before storage", async () => {
  let authorizations = 0;
  for (const name of ["Checkout latency", "checkout.latency", "checkout__latency", "métrique", `a${"1".repeat(63)}`]) {
    const response = await POSTUsing(new Request("http://localhost/api/control/definitions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(draft(name)),
    }), async () => {
      authorizations += 1;
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        fields: {
          name: ["Use 1–63 lowercase letters, digits, and single underscores; start with a letter and end with a letter or digit."],
        },
      },
    });
  }
  expect(authorizations).toBe(5);
});
