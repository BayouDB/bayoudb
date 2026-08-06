import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { requireSameOrigin } from "../lib/auth/request";
import {
  getSessionUsing,
  requireSessionUsing,
  verifyAdminCredential,
} from "../lib/auth/session";

const saved = { ...process.env };

beforeEach(() => {
  process.env.BAYOU_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.BAYOU_ADMIN_USERNAME = "admin";
  process.env.BAYOU_ADMIN_PASSWORD = "correct horse battery staple";
  process.env.BAYOU_PUBLIC_URL = "https://bayou.test";
});

afterEach(() => {
  process.env = { ...saved };
});

describe("UI authentication", () => {
  test("maps only the fixed Better Auth user to the Bayou principal", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const principal = await getSessionUsing(
      async () => ({
        user: { id: "deployment-admin" },
        session: { expiresAt },
      }),
      new Request("https://bayou.test/api/control/descriptors"),
    );
    expect(principal).toEqual({
      subject: "deployment-admin",
      capabilities: expect.arrayContaining(["definitions:write", "queries:read"]),
      expiresAt,
    });

    expect(await getSessionUsing(
      async () => ({
        user: { id: "another-user" },
        session: { expiresAt },
      }),
      new Request("https://bayou.test/api/control/descriptors"),
    )).toBeNull();
  });

  test("invalid and expired Better Auth sessions fail closed", async () => {
    const request = new Request("https://bayou.test/api/control/descriptors");
    expect(await getSessionUsing(async () => null, request)).toBeNull();
    expect(await getSessionUsing(
      async () => ({
        user: { id: "deployment-admin" },
        session: { expiresAt: new Date("2020-01-01T00:00:00Z") },
      }),
      request,
    )).toBeNull();
    expect(await getSessionUsing(
      async () => ({
        user: { id: "deployment-admin" },
        session: { expiresAt: "not-a-date" },
      }),
      request,
    )).toBeNull();
  });

  test("passes request headers to the Better Auth session reader", async () => {
    const request = new Request("https://bayou.test/api/control/descriptors", {
      headers: {
        cookie: "better-auth.session_token=opaque",
        authorization: "Bearer engine-token",
      },
    });
    const principal = await getSessionUsing(
      async (requestHeaders) => {
        expect(requestHeaders.get("cookie")).toBe("better-auth.session_token=opaque");
        expect(requestHeaders.get("authorization")).toBe("Bearer engine-token");
        return null;
      },
      request,
    );
    expect(principal).toBeNull();
    await expect(requireSessionUsing(async () => null, request, "queries:read"))
      .rejects.toMatchObject({ code: "unauthenticated" });
  });

  test("checks deployment credentials and mutation origin", () => {
    expect(verifyAdminCredential("admin", "correct horse battery staple")).toBeTrue();
    expect(verifyAdminCredential("admin", "wrong")).toBeFalse();
    expect(() => requireSameOrigin(new Request("https://bayou.test/api", {
      method: "POST",
      headers: { origin: "https://bayou.test" },
    }))).not.toThrow();
    expect(() => requireSameOrigin(new Request("https://bayou.test/api", {
      method: "POST",
      headers: { origin: "https://evil.test" },
    }))).toThrow("Same-origin");
  });
});
