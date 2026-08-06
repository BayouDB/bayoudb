import { beforeAll, describe, expect, test } from "bun:test";

let post: (request: Request) => Promise<Response>;

beforeAll(async () => {
  process.env.BAYOU_PUBLIC_URL = "http://127.0.0.1:3000";
  process.env.BAYOU_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.BAYOU_ADMIN_USERNAME = "admin";
  process.env.BAYOU_ADMIN_PASSWORD = "unit-test-admin-password";
  process.env.DATABASE_URL ??= "postgres://bayou:bayou_dev_password@127.0.0.1:5432/bayoudb";
  ({ POST: post } = await import("../app/api/mcp/route"));
});

function request(headers: HeadersInit = {}) {
  return new Request("http://127.0.0.1:3000/api/mcp", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  });
}

describe("POST /api/mcp perimeter", () => {
  test("rejects an untrusted Host before bearer verification", async () => {
    const response = await post(request({ host: "untrusted.example" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: "Host is not allowed" } });
  });

  test("rejects an untrusted browser Origin before bearer verification", async () => {
    const response = await post(request({ origin: "https://untrusted.example" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: "Origin is not allowed" } });
  });
});
