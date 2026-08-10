import { createHash } from "node:crypto";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { hasPermission } from "../lib/auth/authorization";
import { authorizeQueryRequest, authorizeQueryRequestUsing } from "../lib/auth/query";
import type { BrowserAuthSession, QueryKeyPrincipal } from "../lib/db/access-control";
import type { Database } from "../lib/db/client";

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
function databaseForPrincipal(): Database {
  let call = 0;
  return {
    execute: async () => call++ === 0
      ? [{ userId: "deployment-admin", storedGeneration: 1, currentGeneration: 1 }]
      : [{
          subject: "deployment-admin",
          name: "Deployment administrator",
          email: "deployment-admin@bayoudb.invalid",
          passwordChangeRequired: false,
          roles: [{
            id: "administrator-role",
            name: "Administrator",
            systemKey: "administrator",
            permissions: null,
            namespaceAccess: { kind: "all" },
          }],
        }],
  } as unknown as Database;
}

test("accepts a configured byq key and observes revocation on the next request", async () => {
  expect(await authorizeQueryRequest(bearer(queryKey))).toMatchObject({
    kind: "query_key",
    permission: "queries:read",
    namespaceAccess: { kind: "all" },
  } satisfies Partial<QueryKeyPrincipal>);
  process.env.BAYOU_QUERY_KEY_SHA256 = "";
  await expect(authorizeQueryRequest(bearer(queryKey))).rejects.toMatchObject({ code: "unauthenticated" });
});

test("rejects ingestion, sync, malformed, and unknown query credentials", async () => {
  for (const credential of [`byu_${"A".repeat(43)}`, "engine-sync-secret", "byq_short", `byq_${"B".repeat(43)}`]) {
    await expect(authorizeQueryRequest(bearer(credential))).rejects.toMatchObject({ code: "unauthenticated" });
  }
});

test("browser requests use the Better Auth session seam", async () => {
  const authSession: BrowserAuthSession = {
    user: { id: "deployment-admin" },
    session: {
      id: "session",
      expiresAt: new Date(Date.now() + 60_000),
      userSessionGeneration: 1,
    },
  };
  const principal = await authorizeQueryRequestUsing(
    async (_headers): Promise<BrowserAuthSession> => authSession,
    browserRequest,
    databaseForPrincipal(),
  );
  expect(principal.kind).toBe("user");
  expect(principal.subject).toBe("deployment-admin");
  if (principal.kind !== "user") throw new Error("Expected a browser user principal");
  expect(hasPermission(principal, "queries:read")).toBeTrue();
  await expect(authorizeQueryRequestUsing(async () => null, browserRequest))
    .rejects.toMatchObject({ code: "unauthenticated" });
});

