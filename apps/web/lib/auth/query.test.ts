import { createHash } from "node:crypto";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { SignJWT } from "jose";

import { authorizeQueryRequest } from "./query";
import { SESSION_COOKIE } from "./session";

const queryKey = `byq_${"A".repeat(43)}`;
const originalDigest = process.env.BAYOU_QUERY_KEY_SHA256;
const originalSecret = process.env.BAYOU_SESSION_SECRET;

beforeEach(() => {
  process.env.BAYOU_SESSION_SECRET = "query-auth-test-secret-at-least-32-bytes";
  process.env.BAYOU_QUERY_KEY_SHA256 = createHash("sha256").update(queryKey).digest("hex");
});

afterEach(() => {
  if (originalDigest === undefined) delete process.env.BAYOU_QUERY_KEY_SHA256;
  else process.env.BAYOU_QUERY_KEY_SHA256 = originalDigest;
  if (originalSecret === undefined) delete process.env.BAYOU_SESSION_SECRET;
  else process.env.BAYOU_SESSION_SECRET = originalSecret;
});

function bearer(value: string): Request {
  return new Request("http://localhost/api/query/v1", { headers: { authorization: `Bearer ${value}` } });
}

async function sessionRequest(capabilities: string[]): Promise<Request> {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ capabilities })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject("deployment-admin")
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(new TextEncoder().encode(process.env.BAYOU_SESSION_SECRET!));
  return new Request("http://localhost/api/query/v1", { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
}

test("accepts a configured byq key and observes revocation on the next request", async () => {
  expect((await authorizeQueryRequest(bearer(queryKey))).capabilities).toContain("queries:read");
  process.env.BAYOU_QUERY_KEY_SHA256 = "";
  await expect(authorizeQueryRequest(bearer(queryKey))).rejects.toMatchObject({ code: "unauthenticated" });
});

test("rejects ingestion, sync, malformed, and unknown query credentials", async () => {
  for (const credential of [`byu_${"A".repeat(43)}`, "engine-sync-secret", "byq_short", `byq_${"B".repeat(43)}`]) {
    await expect(authorizeQueryRequest(bearer(credential))).rejects.toMatchObject({ code: "unauthenticated" });
  }
});

test("browser sessions require queries:read", async () => {
  await expect(authorizeQueryRequest(await sessionRequest(["definitions:read"]))).rejects.toMatchObject({ code: "forbidden" });
  expect((await authorizeQueryRequest(await sessionRequest(["queries:read"]))).subject).toBe("deployment-admin");
});
