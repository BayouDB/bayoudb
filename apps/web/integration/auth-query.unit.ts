import { createHash } from "node:crypto";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { authorizeQueryRequest, authorizeQueryRequestUsing } from "../lib/auth/query";

const queryKey = `byq_${"A".repeat(43)}`;
const originalDigest = process.env.BAYOU_QUERY_KEY_SHA256;
const browserRequest = new Request("http://localhost/api/query/v1", {
  headers: { cookie: "better-auth.session_token=opaque" },
});

beforeEach(() => {
  process.env.BAYOU_QUERY_KEY_SHA256 = createHash("sha256").update(queryKey).digest("hex");
});

afterEach(() => {
  if (originalDigest === undefined) delete process.env.BAYOU_QUERY_KEY_SHA256;
  else process.env.BAYOU_QUERY_KEY_SHA256 = originalDigest;
});

function bearer(value: string): Request {
  return new Request("http://localhost/api/query/v1", { headers: { authorization: `Bearer ${value}` } });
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

test("browser requests use the Better Auth session seam", async () => {
  const principal = await authorizeQueryRequestUsing(
    async () => ({
      user: { id: "deployment-admin" },
      session: { expiresAt: new Date(Date.now() + 60_000) },
    }),
    browserRequest,
  );
  expect(principal.subject).toBe("deployment-admin");
  expect(principal.capabilities).toContain("queries:read");
  await expect(authorizeQueryRequestUsing(async () => null, browserRequest))
    .rejects.toMatchObject({ code: "unauthenticated" });
});
