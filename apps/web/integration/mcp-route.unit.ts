import { beforeAll, describe, expect, test } from "bun:test";
import {
  POST as post,
  createMcpTransportHandler,
} from "../app/api/mcp/route";


const authInfo = {
  token: "test-token",
  clientId: "test-client",
  scopes: [],
  resource: new URL("http://127.0.0.1:3000/api/mcp"),
};

beforeAll(() => {
  process.env.BAYOU_PUBLIC_URL = "http://127.0.0.1:3000";
  process.env.BAYOU_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.BAYOU_ADMIN_USERNAME = "admin";
  process.env.BAYOU_ADMIN_PASSWORD = "unit-test-admin-password";
  process.env.DATABASE_URL ??= "postgres://bayou:bayou_dev_password@127.0.0.1:5432/bayoudb";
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

function legacyInitializeRequest() {
  return new Request("http://127.0.0.1:3000/api/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex", version: "0.146.1" },
      },
    }),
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

  test("serves Codex's 2025 protocol through the stateless compatibility transport", async () => {
    const response = await createMcpTransportHandler("stateless").fetch(
      legacyInitializeRequest(),
      { authInfo },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"protocolVersion":"2025-06-18"');
  });

  test("keeps deployments strict about the 2025 protocol", async () => {
    const response = await createMcpTransportHandler("reject").fetch(
      legacyInitializeRequest(),
      { authInfo },
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});
