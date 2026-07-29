import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { requireSameOrigin } from "./request";
import {
  createSessionToken,
  getSession,
  SESSION_COOKIE,
  sessionFromToken,
  verifyAdminCredential,
} from "./session";

const saved = { ...process.env };

beforeEach(() => {
  process.env.BAYOU_SESSION_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.BAYOU_ADMIN_USERNAME = "admin";
  process.env.BAYOU_ADMIN_PASSWORD = "correct horse battery staple";
  process.env.BAYOU_PUBLIC_ORIGIN = "https://bayou.test";
});

afterEach(() => {
  process.env = { ...saved };
});

describe("UI authentication", () => {
  test("issues a capability-bearing expiring session", async () => {
    const now = new Date();
    const token = await createSessionToken(now);
    const principal = await sessionFromToken(token);
    expect(principal?.subject).toBe("deployment-admin");
    expect(principal?.capabilities).toContain("definitions:write");
    expect(principal?.expiresAt.getTime()).toBe(Math.floor(now.getTime() / 1000) * 1000 + 8 * 60 * 60 * 1000);
  });

  test("invalid and expired sessions fail closed", async () => {
    expect(await sessionFromToken("not-a-token")).toBeNull();
    const expired = await createSessionToken(new Date("2020-01-01T00:00:00Z"));
    expect(await sessionFromToken(expired)).toBeNull();
  });

  test("reads browser cookies but rejects engine bearer credentials", async () => {
    const token = await createSessionToken();
    const browser = new Request("http://localhost/api/control/descriptors", {
      headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(token)}` },
    });
    expect((await getSession(browser))?.subject).toBe("deployment-admin");
    const engine = new Request("http://localhost/api/control/descriptors", {
      headers: { authorization: "Bearer engine-token" },
    });
    expect(await getSession(engine)).toBeNull();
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
