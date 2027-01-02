import { hostname } from "node:os";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { readBayouAuthConfig } from "../lib/auth/better-auth";
import { canonicalCredentialEmail, credentialDigest } from "../lib/auth/login-throttle";
import { authorizationSucceeded } from "../lib/auth/oauth-query";
import { requireSameOrigin } from "../lib/auth/request";
import type { BrowserAuthSession } from "../lib/db/access-control";
import type { Database } from "../lib/db/client";
import {
  getSessionUsing,
  requireSessionUsing,
} from "../lib/auth/session";

const saved = { ...process.env };

beforeEach(() => {
  process.env.BAYOU_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.BAYOU_ADMIN_USERNAME = "admin";
  process.env.BAYOU_ADMIN_PASSWORD = "correct horse battery staple";
  process.env.BAYOU_PUBLIC_URL = "https://bayou.test";
  delete process.env.BAYOU_DEMO_MODE;
});

afterEach(() => {
  process.env = { ...saved };
});

function databaseForPrincipal(userId = "deployment-admin"): Database {
  let call = 0;
  return {
    execute: async () => {
      if (call++ === 0) {
        return [{ tenantId: "default",  userId, storedGeneration: 1, currentGeneration: 1 }];
      }
      return [{
        subject: userId,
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
      }];
    },
  } as unknown as Database;
}

function emptyDatabase(): Database {
  return { execute: async () => [] } as unknown as Database;
}

describe("UI authentication", () => {
  test("maps only the fixed Better Auth user to the Bayou principal", async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const authSession: BrowserAuthSession = {
      user: { id: "deployment-admin" },
      session: { id: "deployment-session", expiresAt, userSessionGeneration: 1 },
    };
    const principal = await getSessionUsing(
      async () => authSession,
      new Request("https://bayou.test/api/control/descriptors"),
      databaseForPrincipal(),
    );
    expect(principal).toEqual({ tenantId: "default",
      kind: "user",
      subject: "deployment-admin",
      name: "Deployment administrator",
      email: "deployment-admin@bayoudb.invalid",
      roles: [{
        id: "administrator-role",
        name: "Administrator",
        systemKey: "administrator",
        permissions: [],
        namespaceAccess: { kind: "all" },
      }],
      passwordChangeRequired: false,
      authentication: {
        kind: "browser",
        sessionId: "deployment-session",
        expiresAt,
      },
    });

    expect(await getSessionUsing(
      async () => ({
        ...authSession,
        user: { id: "another-user" },
      }),
      new Request("https://bayou.test/api/control/descriptors"),
      emptyDatabase(),
    )).toBeNull();
  });

  test("invalid and expired Better Auth sessions fail closed", async () => {
    const request = new Request("https://bayou.test/api/control/descriptors");
    expect(await getSessionUsing(async () => null, request)).toBeNull();
    expect(await getSessionUsing(
      async () => ({
        user: { id: "deployment-admin" },
        session: {
          id: "expired-session",
          expiresAt: new Date("2020-01-01T00:00:00Z"),
          userSessionGeneration: 1,
        },
      }),
      request,
    )).toBeNull();
    expect(await getSessionUsing(
      async () => ({
        user: { id: "deployment-admin" },
        session: {
          id: "malformed-session",
          expiresAt: "not-a-date",
          userSessionGeneration: 1,
        },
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
    await expect(requireSessionUsing(async () => null, request))
      .rejects.toMatchObject({ code: "unauthenticated" });
  });

  test("checks deployment credentials and mutation origin", () => {
    const config = readBayouAuthConfig();
    expect(config.adminUsername).toBe("admin");
    expect(config.adminPassword).toBe("correct horse battery staple");
    expect(canonicalCredentialEmail(" Admin@Example.COM ")).toBe("admin@example.com");
    expect(credentialDigest(" Admin@Example.COM ")).toBe(credentialDigest("admin@example.com"));
    expect(() => requireSameOrigin(new Request("https://bayou.test/api", {
      method: "POST",
      headers: { origin: "https://bayou.test" },
    }))).not.toThrow();
    expect(() => requireSameOrigin(new Request("https://bayou.test/api", {
      method: "POST",
      headers: { origin: "https://evil.test" },
    }))).toThrow("Same-origin");
  });

  test("rejects non-loopback HTTP outside exact demo mode", () => {
    process.env.BAYOU_PUBLIC_URL = "http://192.0.2.10:3100";
    for (const demoMode of [undefined, "true"]) {
      if (demoMode === undefined) delete process.env.BAYOU_DEMO_MODE;
      else process.env.BAYOU_DEMO_MODE = demoMode;
      expect(() => readBayouAuthConfig()).toThrow(
        "BAYOU_PUBLIC_URL must use HTTPS except on loopback or in demo mode",
      );
    }
  });

  test("HTTP demo launcher matches the machine hostname, port and Origin together", () => {
    process.env.BAYOU_DEMO_MODE = "1";
    process.env.BAYOU_DEMO_HOST = "192.0.2.10";
    process.env.BAYOU_PUBLIC_URL = "http://192.0.2.10:3100";
    const machine = hostname().toLowerCase() + ":3100";
    const check = (host: string, origin = "http://" + host) =>
      requireSameOrigin(new Request("http://127.0.0.1:3100/api", { headers: { host, origin } }));
    for (const host of [machine, "localhost:3100", "127.0.0.1:3100", "192.0.2.10:3100"]) check(host);
    for (const host of ["other.test:3100", hostname() + ":3101"]) {
      expect(() => check(host)).toThrow("Same-origin");
    }
    expect(() => check(machine, "http://192.0.2.10:3100")).toThrow("Same-origin");
    expect(() => check(machine, "https://" + machine)).toThrow("Same-origin");
    delete process.env.BAYOU_DEMO_MODE;
    process.env.BAYOU_PUBLIC_URL = "http://127.0.0.1:3100";
    expect(() => check(machine)).toThrow("Same-origin");
  });

  test("accepts one LAN HTTP origin in exact demo mode without weakening same-origin checks", () => {
    process.env.BAYOU_PUBLIC_URL = "http://192.0.2.10:3100";
    process.env.BAYOU_DEMO_MODE = "1";

    const config = readBayouAuthConfig();
    expect(config.publicUrl.origin).toBe("http://192.0.2.10:3100");
    expect(config.issuer).toBe("http://192.0.2.10:3100/api/auth");
    expect(config.resource).toBe("http://192.0.2.10:3100/api/mcp");
    expect(config.jwksUrl).toBe("http://192.0.2.10:3100/api/auth/jwks");
    expect(() => requireSameOrigin(new Request("http://192.0.2.10:3100/api", {
      method: "POST",
      headers: { origin: "http://192.0.2.10:3100" },
    }))).not.toThrow();
    expect(() => requireSameOrigin(new Request("http://192.0.2.10:3100/api", {
      method: "POST",
      headers: { origin: "http://192.0.2.11:3100" },
    }))).toThrow("Same-origin");
  });
});

test("OAuth callback errors differ from registered query parameters", async () => {
  const base = new URL("https://bayou.test");
  const redirect = "https://client.example/callback?error=display";
  const query = new URLSearchParams({ redirect_uri: redirect }).toString();
  for (const suffix of ["&code=issued", "#code=issued"]) {
    expect(await authorizationSucceeded(redirect + suffix, base, query, "test")).toBeTrue();
  }
  for (const suffix of ["&error=invalid_request", "#error=invalid_request", ""]) {
    expect(await authorizationSucceeded(redirect + suffix, base, query, "test")).toBeFalse();
  }
  expect(await authorizationSucceeded("/oauth/consent?sig=signed", base, query, "test")).toBeTrue();
});
