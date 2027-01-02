import { createOrganizationUsing, switchOrganization } from "../lib/auth/organizations";
import { getSession } from "../lib/auth/session";
import * as authProvider from "../lib/auth/better-auth";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { drizzle } from "drizzle-orm/postgres-js";
import { createLocalJWKSet, decodeJwt, jwtVerify } from "jose";
import postgres, { type Sql } from "postgres";
import { z } from "zod";

import {
  createBayouAuth,
  MCP_SCOPE_DESCRIPTIONS,
  omitDemoIssuerResponseRequirement,
} from "../lib/auth/better-auth";
import {
  disconnectConnectedClientUsing,
  listConnectedClientsUsing,
} from "../lib/auth/connected-clients";
import { protectedResourceMetadata } from "../lib/auth/discovery";
import * as schema from "../lib/db/schema";

const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
const endpointPort = portProbe.port!;
portProbe.stop(true);
const endpointOrigin = `http://127.0.0.1:${endpointPort}`;
const maintenanceUrl =
  process.env.BAYOU_TEST_POSTGRES_URL ??
  "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";
const runId = (process.env.BAYOU_TEST_RUN_ID ?? `${process.pid}`).replace(/[^a-z0-9_]/g, "_");
const databaseName = `bayou_mcp_${runId}_${Date.now().toString(36)}`;
const databaseUrl = new URL(maintenanceUrl);
databaseUrl.pathname = `/${databaseName}`;
const admin = postgres(maintenanceUrl, { max: 1 });
const sql = postgres(databaseUrl.toString(), { max: 2 });
const database = drizzle(sql, { schema });
const migrationsDirectory = path.resolve(import.meta.dir, "../../../migrations/postgres");
const webDirectory = path.resolve(import.meta.dir, "..");
const authEnvironment = {
  DATABASE_URL: databaseUrl.toString(),
  BAYOU_PUBLIC_URL: `${endpointOrigin}`,
  BAYOU_AUTH_SECRET: "mcp-live-auth-secret-at-least-32-bytes",
  BAYOU_ADMIN_USERNAME: "admin",
  BAYOU_ADMIN_PASSWORD: "mcp-live-password",
  BAYOU_SESSION_SECONDS: "3600",
} as const;

const tokenResponseSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  token_type: z.literal("Bearer"),
  expires_in: z.number(),
  scope: z.string(),
});

type AuthHandler = {
  handler(request: Request): Promise<Response>;
};

async function formRequest(
  auth: AuthHandler,
  pathname: string,
  values: Record<string, string>,
): Promise<Response> {
  return auth.handler(new Request(`${endpointOrigin}/api/auth${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  }));
}

async function applyMigrations(client: Sql) {
  const files = (await readdir(migrationsDirectory)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const migration = await readFile(path.join(migrationsDirectory, file), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) await client.unsafe(statement);
    }
  }
}

async function runBootstrap() {
  const child = Bun.spawn(["bun", "run", "auth:bootstrap"], {
    cwd: webDirectory,
    env: {
      ...process.env,
      ...authEnvironment,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`auth:bootstrap failed:\n${stderr}`);
  return stdout;
}

beforeAll(async () => {
  await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
  await applyMigrations(sql);
  Object.assign(process.env, authEnvironment);
}, 30_000);

afterAll(async () => {
  await sql.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end();
}, 30_000);

describe("hosted MCP auth foundation", () => {
  test("fresh bootstrap creates one fixed credential account and is idempotent", async () => {
    expect(await runBootstrap()).toContain("Deployment administrator created");
    expect(await runBootstrap()).toContain("Deployment administrator already exists");

    const users = await sql<{ id: string; email: string }[]>`
      SELECT id, email FROM "user" ORDER BY id
    `;
    const accounts = await sql<{
      user_id: string;
      issuer: string;
      account_id: string;
      provider_id: string;
      password: string | null;
    }[]>`
      SELECT user_id, issuer, account_id, provider_id, password
      FROM account
      ORDER BY id
    `;

    expect([...users]).toEqual([
      { id: "deployment-admin", email: "deployment-admin@bayoudb.invalid" },
    ]);
    expect([...accounts]).toEqual([
      {
        user_id: "deployment-admin",
        issuer: "local:credential",
        account_id: "deployment-admin",
        provider_id: "credential",
        password: "bayou-env-password-v1",
      },
    ]);
  });

  test("browser login creates a Better Auth session and logout revokes it", async () => {
    await runBootstrap();
    const [{ POST: login }, { POST: logout }, { getSession }] = await Promise.all([
      import("../app/api/auth/login/route"),
      import("../app/api/auth/logout/route"),
      import("../lib/auth/session"),
    ]);
    const loginResponse = await login(new Request(
      `${endpointOrigin}/api/auth/login`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: `${endpointOrigin}`,
        },
        body: JSON.stringify({
          identifier: "admin",
          password: "mcp-live-password",
        }),
      },
    ));
    expect(loginResponse.status).toBe(200);
    const cookie = loginResponse.headers.getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    expect(cookie).toContain("session_token=");
    const sessionRequest = new Request(
      `${endpointOrigin}/api/control/descriptors`,
      { headers: { cookie } },
    );
    expect((await getSession(sessionRequest))?.subject).toBe("deployment-admin");

    const logoutResponse = await logout(new Request(
      `${endpointOrigin}/api/auth/logout`,
      {
        method: "POST",
        headers: {
          cookie,
          origin: `${endpointOrigin}`,
        },
      },
    ));
    expect(logoutResponse.status).toBe(200);
    expect(await getSession(sessionRequest)).toBeNull();
  });

  test("CIMD authorization issues, refreshes, discovers, and revokes an MCP token", async () => {
    await runBootstrap();
    const clientId = "https://client.example/mcp.json";
    const redirectUri = "https://client.example/callback";
    const verifier = "mcp-live-verifier-abcdefghijklmnopqrstuvwxyz0123456789";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const auth = createBayouAuth({
      database,
      fetchClientMetadataResource: async (input) => {
        expect(input.toString()).toBe(clientId);
        return Response.json({
          client_id: clientId,
          client_name: "MCP live client",
          client_uri: "https://client.example",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        });
      },
    });
    const signIn = await auth.api.signInEmail({
      body: {
        email: "deployment-admin@bayoudb.invalid",
        password: "mcp-live-password",
      },
      returnHeaders: true,
    });
    const cookie = signIn.headers.getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");

    const authorizationParams = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "queries:read definitions:read definitions:write validation:write offline_access",
      resource: `${endpointOrigin}/api/mcp`,
      state: "mcp-live-state",
    });
    expect(MCP_SCOPE_DESCRIPTIONS["validation:write"]).toBe(
      "Publish one bounded event to validate metric collection.",
    );
    const authorize = async (
      overrides: Record<string, string | null> = {},
      sessionCookie = cookie,
    ) => {
      const params = new URLSearchParams(authorizationParams);
      for (const [key, value] of Object.entries(overrides)) {
        if (value === null) params.delete(key);
        else params.set(key, value);
      }
      const url = new URL(`${endpointOrigin}/api/auth/oauth2/authorize`);
      url.search = params.toString();
      return auth.handler(new Request(url, {
        headers: sessionCookie ? { cookie: sessionCookie } : undefined,
      }));
    };

    const missingSession = await authorize({ X: "extension" }, "");
    expect(missingSession.status).toBe(302);
    expect(missingSession.headers.get("location")).toContain("/login?");

    // Make the metadata endpoint fail only after the login challenge.
    const { POST: login } = await import("../app/api/auth/login/route");
    const signed = new URL(missingSession.headers.get("location")!, endpointOrigin).search.slice(1);
    expect(await authProvider.validateSignedOAuthQuery(signed, authEnvironment.BAYOU_AUTH_SECRET)).toBe(signed);
    expect(await authProvider.validateSignedOAuthQuery(signed + "&X=modified", authEnvironment.BAYOU_AUTH_SECRET)).toBeUndefined();
    const resume = (password: string, identifier = "admin") => login(new Request(endpointOrigin + "/api/auth/login", {
      method: "POST",
      headers: { origin: endpointOrigin, "content-type": "application/json" },
      body: JSON.stringify({ identifier, password, oauth_query: signed }),
    }));
    expect((await resume("incorrect", "user@example")).status).toBe(401);
    expect((await resume("incorrect")).status).toBe(401);
    const attempts = await database.select().from(schema.loginThrottle);
    expect(attempts.some((row) => row.failedAttempts === 1)).toBeTrue();
    const sessions = await database.select().from(schema.session);
    const create = authProvider.createBayouAuth;
    let changed = false;
    const unavailable = spyOn(authProvider, "createBayouAuth").mockImplementation((options) =>
      create({ ...options, fetchClientMetadataResource: async () => changed
        ? Response.json({ client_id: clientId, client_name: "MCP live client",
          redirect_uris: ["https://client.example/changed"], grant_types: ["authorization_code"],
          response_types: ["code"], token_endpoint_auth_method: "none" })
        : new Response(null, { status: 503 }) }));
    try {
      expect((await resume(authEnvironment.BAYOU_ADMIN_PASSWORD)).status).toBe(502);
      changed = true;
      const rejected = await resume(authEnvironment.BAYOU_ADMIN_PASSWORD);
      expect(rejected.status).toBe(502);
      expect(rejected.headers.get("set-cookie")).toBeNull();
      expect(unavailable).toHaveBeenCalledTimes(2);
    } finally {
      unavailable.mockRestore();
    }
    expect(await database.select().from(schema.loginThrottle)).toEqual(attempts);
    expect(await database.select().from(schema.session)).toHaveLength(sessions.length);

    const unsupported = await authorize({ prompt: "create" }, "");
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ error: "invalid_request" });

    const form = new URLSearchParams(authorizationParams);
    form.set("prompt", "create");
    const post = await auth.handler(new Request(
      `${endpointOrigin}/api/auth/oauth2/authorize?resource=${encodeURIComponent(endpointOrigin + "/api/mcp")}`,
      { method: "POST", body: form },
    ));
    expect(post.status).toBe(400);
    expect(await post.json()).toMatchObject({ error: "invalid_request" });

    form.delete("prompt");
    const postAuthorization = (suffix: string) => auth.handler(new Request(
      `${endpointOrigin}/api/auth/oauth2/authorize${suffix}`, { method: "POST", body: form },
    ));
    expect((await postAuthorization("")).headers.get("location")).toContain("/login?");
    expect((await postAuthorization("?resource=other")).status).toBe(400);
    form.set("resource", "other");
    form.append("resource", endpointOrigin + "/api/mcp");
    expect((await postAuthorization("")).status).toBe(400);
    form.delete("resource");
    expect((await postAuthorization("?resource=" + encodeURIComponent(endpointOrigin + "/api/mcp"))).status).toBe(400);

    const plainPkce = await authorize({ code_challenge_method: "plain" });
    expect(plainPkce.status).toBe(302);
    expect(plainPkce.headers.get("location")).toContain("error=invalid_request");

    const missingResource = await authorize({ resource: null });
    expect(missingResource.status).toBe(400);

    const badResource = await authorize({ resource: "https://untrusted.example/api/mcp" });
    expect(badResource.status).toBe(400);

    const redirectMismatch = await authorize({
      redirect_uri: "https://untrusted.example/callback",
    });
    expect(redirectMismatch.status).toBe(302);
    expect(redirectMismatch.headers.get("location")).not.toContain("untrusted.example");
    expect(redirectMismatch.headers.get("location")).toContain("error=invalid_redirect");

    const unsignedConsent = await auth.handler(new Request(
      `${endpointOrigin}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          accept: true,
          oauth_query: authorizationParams.toString(),
        }),
      },
    ));
    expect(unsignedConsent.status).toBe(400);

    const deniedAuthorization = await authorize({ state: "mcp-denied-state" });
    const deniedLocation = deniedAuthorization.headers.get("location");
    if (!deniedLocation) throw new Error("Denied authorization did not reach consent");
    const deniedQuery = new URL(
      deniedLocation,
      authEnvironment.BAYOU_PUBLIC_URL,
    ).search.slice(1);
    const deniedConsent = await auth.handler(new Request(
      `${endpointOrigin}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ accept: false, oauth_query: deniedQuery }),
      },
    ));
    expect(deniedConsent.status).toBe(200);
    const deniedCallback = z.object({ url: z.string() }).parse(await deniedConsent.json());
    const deniedUrl = new URL(deniedCallback.url);
    expect(deniedUrl.searchParams.get("error")).toBe("access_denied");
    expect(deniedUrl.searchParams.get("state")).toBe("mcp-denied-state");

    const authorizeResponse = await authorize();
    expect(authorizeResponse.status).toBe(302);
    const consentLocation = authorizeResponse.headers.get("location");
    expect(consentLocation).toContain("/oauth/consent?");
    if (!consentLocation) throw new Error("Authorization did not redirect to consent");
    const oauthQuery = new URL(consentLocation, authEnvironment.BAYOU_PUBLIC_URL).search.slice(1);
    const consentResponse = await auth.handler(new Request(
      `${endpointOrigin}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
        },
        body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
      },
    ));
    expect(consentResponse.status).toBe(200);
    const consent = z.object({ url: z.string() }).parse(await consentResponse.json());
    const callback = new URL(consent.url);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    expect(callback.searchParams.get("state")).toBe("mcp-live-state");
    const code = callback.searchParams.get("code");
    if (!code) throw new Error("Consent did not issue an authorization code");

    const tokenResponse = await formRequest(auth, "/oauth2/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: `${endpointOrigin}/api/mcp`,
    });
    expect(tokenResponse.status).toBe(200);
    const firstToken = tokenResponseSchema.parse(await tokenResponse.json());
    expect(firstToken.expires_in).toBeLessThanOrEqual(300);
    expect(firstToken.scope.split(" ").sort()).toEqual([
      "definitions:read",
      "definitions:write",
      "offline_access",
      "queries:read",
      "validation:write",
    ]);
    const limitedVerifier = "mcp-live-limited-verifier-abcdefghijklmnopqrstuvwxyz";
    const limitedChallenge = createHash("sha256")
      .update(limitedVerifier)
      .digest("base64url");
    const limitedAuthorization = await authorize({
      scope: "queries:read offline_access",
      code_challenge: limitedChallenge,
      state: "mcp-live-limited-state",
    });
    expect(limitedAuthorization.status).toBe(302);
    const limitedLocation = limitedAuthorization.headers.get("location");
    if (!limitedLocation) throw new Error("Limited authorization did not issue a redirect");
    const limitedCallback = new URL(limitedLocation, authEnvironment.BAYOU_PUBLIC_URL);
    expect(limitedCallback.origin + limitedCallback.pathname).toBe(redirectUri);
    const limitedCode = limitedCallback.searchParams.get("code");
    if (!limitedCode) throw new Error("Limited authorization did not issue a code");
    const limitedTokenResponse = await formRequest(auth, "/oauth2/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code: limitedCode,
      code_verifier: limitedVerifier,
      redirect_uri: redirectUri,
      resource: `${endpointOrigin}/api/mcp`,
    });
    expect(limitedTokenResponse.status).toBe(200);
    const limitedToken = tokenResponseSchema.parse(await limitedTokenResponse.json());
    expect(limitedToken.scope.split(" ").sort()).toEqual(["offline_access", "queries:read"]);
    const claims = decodeJwt(firstToken.access_token);
    expect(claims.sub).toBe("deployment-admin");
    expect(claims.bayou_tenant_id).toBe("default");
    expect(typeof claims.bayou_membership_id).toBe("string");
    expect(claims.aud).toBe(`${endpointOrigin}/api/mcp`);
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBeLessThanOrEqual(300);
    const jwksResponse = await auth.handler(new Request(
      `${endpointOrigin}/api/auth/jwks`,
    ));
    expect(jwksResponse.status).toBe(200);
    const jwks = z.object({ keys: z.array(z.record(z.string(), z.unknown())) })
      .parse(await jwksResponse.json());
    await expect(jwtVerify(
      firstToken.access_token,
      createLocalJWKSet(jwks),
      {
        issuer: `${endpointOrigin}/api/auth`,
        audience: `${endpointOrigin}/api/mcp`,
      },
    )).resolves.toBeDefined();
    const { POST: mcpPost } = await import("../app/api/mcp/route");
    const endpointServer = Bun.serve({
      hostname: "127.0.0.1",
      port: endpointPort,
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/api/mcp") return mcpPost(request);
        if (pathname.startsWith("/api/auth/")) return auth.handler(request);
        return new Response("Not found", { status: 404 });
      },
    });
    const modernRequest = (
      token: string,
      method: string,
      params: Record<string, unknown>,
      id: number,
    ) => fetch(`${endpointOrigin}/api/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "bayou-live-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    try {
      const discover = await modernRequest(
        firstToken.access_token,
        "server/discover",
        {},
        1,
      );
      if (discover.status !== 200) {
        throw new Error(`MCP discover failed (${discover.status}): ${await discover.text()}`);
      }
      expect(await discover.json()).toMatchObject({
        jsonrpc: "2.0",
        result: {
          supportedVersions: ["2026-07-28"],
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: "bayoudb-catalog-operator",
            },
          },
        },
      });

      const tools = await modernRequest(firstToken.access_token, "tools/list", {}, 2);
      expect(tools.status).toBe(200);
      const toolsBody = z.object({
        result: z.object({
          tools: z.array(z.object({ name: z.string() }).passthrough()),
        }).passthrough(),
      }).passthrough().parse(await tools.json());
      expect(toolsBody.result.tools).toHaveLength(24);
      expect(toolsBody.result.tools.some(({ name }) => name.includes("delete"))).toBeFalse();
      const guide = await modernRequest(
        firstToken.access_token,
        "tools/call",
        { name: "get_catalog_operator_guide", arguments: {} },
        3,
      );
      expect(guide.status).toBe(200);
      const guideResponse = z.object({
        result: z.object({
          content: z.array(z.object({ type: z.literal("text"), text: z.string() })).nonempty(),
          structuredContent: z.record(z.string(), z.unknown()),
        }).passthrough(),
      }).passthrough().parse(await guide.json());
      z.object({
        version: z.literal(3),
        workflow: z.array(z.string()).min(8),
        baseMetric: z.object({
          checkoutSuccessCountExample: z.object({
            valueExpression: z.literal("1"),
            granularitySeconds: z.literal(5),
          }),
        }),
        equation: z.object({
          fiveSecondEventsPerSecondExample: z.object({
            formulaAst: z.object({
              kind: z.literal("binary"),
              op: z.literal("/"),
            }),
          }),
        }),
      }).parse(guideResponse.result.structuredContent.guide);
      expect(guideResponse.result.content[0].text).toBe(
        `Catalog Operator guide returned.\n${JSON.stringify(guideResponse.result.structuredContent)}`,
      );


      const namespaces = await modernRequest(
        firstToken.access_token,
        "tools/call",
        { name: "list_namespaces", arguments: { limit: 5 } },
        3,
      );
      if (namespaces.status !== 200) {
        throw new Error(`MCP tool call failed (${namespaces.status}): ${await namespaces.text()}`);
      }
      const namespacesBody = z.object({
        result: z.object({
          content: z.array(z.object({
            type: z.literal("text"),
            text: z.string(),
          })).nonempty(),
          structuredContent: z.object({
            page: z.object({ items: z.array(z.unknown()) }).passthrough(),
          }).passthrough(),
        }).passthrough(),
      }).passthrough().parse(await namespaces.json());
      expect(namespacesBody.result.structuredContent.page.items).toEqual(expect.any(Array));
      expect(namespacesBody.result.content[0].text).toBe(
        `Namespace page returned.\n${JSON.stringify(namespacesBody.result.structuredContent)}`,
      );

      // Real Postgres regression: legacy SSE returns headers before a
      // multi-query catalog operation has completed. Its transaction must be
      // owned by the tool, not the lifetime of transport.fetch().
      const [metricNamespace] = await database.insert(schema.namespaces).values({
        tenantId: "default", name: `mcp-transaction-${runId}`,
      }).returning();
      const [metric] = await database.insert(schema.metricDefinitions).values({
        tenantId: "default", namespaceId: metricNamespace!.id, name: "test_events",
      }).returning();
      await database.insert(schema.metricDefinitionVersions).values({
        tenantId: "default", definitionId: metric!.id, version: 1,
        valueExpression: "1", valueType: "numeric", granularitySeconds: 5,
        rowSourceKind: "event",
      });
      const { createMcpTransportHandler } = await import("../app/api/mcp/route");
      const toolPrincipal = await getSession(new Request(`${endpointOrigin}/`, { headers: { cookie } }));
      const legacyCatalog = await createMcpTransportHandler("stateless").fetch(new Request(`${endpointOrigin}/api/mcp`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 50, method: "tools/call",
          params: { name: "list_metrics", arguments: { namespaceId: metricNamespace!.id } },
        }),
        signal: AbortSignal.timeout(5000),
      }), { authInfo: {
        token: firstToken.access_token, clientId, scopes: ["queries:read"],
        extra: { principal: toolPrincipal },
      } });
      const legacyCatalogBody = await legacyCatalog.text();
      expect(legacyCatalogBody).toContain(`"definitionId":"${metric!.id}"`);
      expect(legacyCatalogBody).not.toContain('"isError":true');
      const modernCatalog = await modernRequest(firstToken.access_token, "tools/call", {
        name: "list_metrics", arguments: { namespaceId: metricNamespace!.id },
      }, 51);
      expect(await modernCatalog.json()).toMatchObject({ result: { structuredContent: {
        page: { items: [{ definitionId: metric!.id, name: "test_events" }], nextCursor: null },
      } } });

      const secondOrg = await createOrganizationUsing(database, { name: "MCP second organization" }, "deployment-admin");
      await database.insert(schema.namespaces).values({ tenantId: secondOrg.id, name: "only-in-second-organization" });
      const principal = await getSession(new Request(`${endpointOrigin}/`, { headers: { cookie } }));
      expect(principal?.tenantId).toBe("default");
      const nextCookie = (await switchOrganization(principal!, secondOrg.id)).split(";", 1)[0]!;
      expect((await getSession(new Request(`${endpointOrigin}/`, { headers: { cookie: nextCookie } })))?.tenantId).toBe(secondOrg.id);
      expect(await getSession(new Request(`${endpointOrigin}/`, { headers: { cookie } }))).toBeNull();
      const oldGrantNamespaces = await modernRequest(firstToken.access_token, "tools/call", { name: "list_namespaces", arguments: { limit: 20 } }, 40);
      expect(oldGrantNamespaces.status).toBe(200);
      expect(await oldGrantNamespaces.text()).not.toContain("only-in-second-organization");

      const createdNamespaceName = `mcp-live-${runId}`;
      const createdNamespace = await modernRequest(
        firstToken.access_token,
        "tools/call",
        { name: "create_namespace", arguments: { name: createdNamespaceName } },
        4,
      );
      expect(createdNamespace.status).toBe(200);
      expect(await createdNamespace.json()).toMatchObject({
        result: {
          structuredContent: {
            namespace: { name: createdNamespaceName },
          },
        },
      });
      const missingScope = await modernRequest(
        limitedToken.access_token,
        "tools/call",
        { name: "publish_validation_event", arguments: { event: { amount: 49.5 } } },
        5,
      );
      expect(missingScope.status).toBe(403);
      expect(missingScope.headers.get("www-authenticate")).toContain("insufficient_scope");
      expect(missingScope.headers.get("www-authenticate")).toContain("validation:write");

      const legacy = await fetch(`${endpointOrigin}/api/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${firstToken.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "legacy", version: "1.0.0" },
          },
        }),
      });
      expect(legacy.status).toBeGreaterThanOrEqual(400);
    } finally {
      endpointServer.stop(true);
    }

    const refreshResponse = await formRequest(auth, "/oauth2/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: firstToken.refresh_token,
      resource: `${endpointOrigin}/api/mcp`,
    });
    expect(refreshResponse.status).toBe(200);
    const refreshedToken = tokenResponseSchema.parse(await refreshResponse.json());
    expect(refreshedToken.refresh_token).not.toBe(firstToken.refresh_token);
    expect(decodeJwt(refreshedToken.access_token).bayou_tenant_id).toBe("default");
    expect(decodeJwt(refreshedToken.access_token).bayou_membership_id).toBe(claims.bayou_membership_id);
    const connectedClients = await listConnectedClientsUsing(database, "deployment-admin");
    expect(connectedClients).toHaveLength(1);
    expect(connectedClients[0]).toMatchObject({
      clientId,
      clientName: "MCP live client",
      scopes: ["queries:read", "definitions:read", "definitions:write", "validation:write", "offline_access"],
    });
    // Removing and re-adding the same person must not resurrect an earlier grant.
    const revocationServer = Bun.serve({ hostname: "127.0.0.1", port: endpointPort, fetch: request =>
      new URL(request.url).pathname === "/api/mcp" ? mcpPost(request) : auth.handler(request),
    });
    try {
      await sql`DELETE FROM member WHERE id = ${String(claims.bayou_membership_id)}`;
      expect((await modernRequest(refreshedToken.access_token, "tools/list", {}, 7)).status).toBe(401);
      await database.insert(schema.member).values({ id: randomUUID(), organizationId: "default", userId: "deployment-admin", role: "owner" });
      expect((await modernRequest(refreshedToken.access_token, "tools/list", {}, 8)).status).toBe(401);
    } finally { revocationServer.stop(true); }
    await disconnectConnectedClientUsing(
      database,
      connectedClients[0]!.consentId,
      "deployment-admin",
    );
    expect(await listConnectedClientsUsing(database, "deployment-admin")).toEqual([]);
    const revokedRefresh = await formRequest(auth, "/oauth2/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshedToken.refresh_token,
      resource: `${endpointOrigin}/api/mcp`,
    });
    expect(revokedRefresh.status).toBe(400);

    const authorizationMetadata = await auth.handler(new Request(
      `${endpointOrigin}/api/auth/.well-known/oauth-authorization-server`,
    ));
    expect(authorizationMetadata.status).toBe(200);
    const authorizationDocument = z.object({
      issuer: z.string(),
      scopes_supported: z.array(z.string()),
    }).passthrough().parse(await authorizationMetadata.json());
    expect(authorizationDocument.issuer).toBe(
      `${endpointOrigin}/api/auth`,
    );
    expect(authorizationDocument.scopes_supported).toContain("queries:read");
    expect(authorizationDocument.scopes_supported).toContain("validation:write");
    expect("registration_endpoint" in authorizationDocument).toBeFalse();
    const resourceMetadata = await protectedResourceMetadata(new Request(
      `${endpointOrigin}/.well-known/oauth-protected-resource/api/mcp`,
    ));
    expect(resourceMetadata.status).toBe(200);
    expect(await resourceMetadata.json()).toMatchObject({
      resource: `${endpointOrigin}/api/mcp`,
      authorization_servers: [`${endpointOrigin}/api/auth`],
    });
    const [{ GET: authorizationAlias }, { GET: resourceAlias }] = await Promise.all([
      import("../app/.well-known/oauth-authorization-server/api/auth/route"),
      import("../app/.well-known/oauth-protected-resource/api/mcp/route"),
    ]);
    expect((await authorizationAlias(new Request(
      `${endpointOrigin}/.well-known/oauth-authorization-server/api/auth`,
    ))).status).toBe(200);
    expect((await resourceAlias(new Request(
      `${endpointOrigin}/.well-known/oauth-protected-resource/api/mcp`,
    ))).status).toBe(200);
    const registration = await auth.handler(new Request(
      `${endpointOrigin}/api/auth/oauth2/register`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Untrusted client",
          redirect_uris: ["https://untrusted.example/callback"],
        }),
      },
    ));
    expect(registration.status).toBe(403);
  });

  test("demo metadata avoids Codex's issuer callback regression", async () => {
    const metadata = () => Response.json({
      issuer: `${endpointOrigin}/api/auth`,
      authorization_response_iss_parameter_supported: true,
    });

    const productionMetadata = await omitDemoIssuerResponseRequirement(
      "/.well-known/oauth-authorization-server/api/auth",
      metadata(),
    );
    expect(await productionMetadata.json()).toMatchObject({
      authorization_response_iss_parameter_supported: true,
    });

    process.env.BAYOU_DEMO_MODE = "1";
    try {
      const demoMetadata = await omitDemoIssuerResponseRequirement(
        "/.well-known/oauth-authorization-server/api/auth",
        metadata(),
      );
      expect(await demoMetadata.json()).not.toHaveProperty(
        "authorization_response_iss_parameter_supported",
      );
    } finally {
      delete process.env.BAYOU_DEMO_MODE;
    }
  });

  test("demo mode registers a CLI with omitted application_type and completes PKCE", async () => {
    process.env.BAYOU_DEMO_MODE = "1";
    try {
      const demoAuth = createBayouAuth({ database });
      const metadata = await demoAuth.handler(new Request(
        `${endpointOrigin}/api/auth/.well-known/oauth-authorization-server`,
      ));
      const document = z.object({
        registration_endpoint: z.string().url(),
      }).parse(await metadata.json());
      expect(document.registration_endpoint).toBe(
        `${endpointOrigin}/api/auth/oauth2/register`,
      );

      const registration = await demoAuth.handler(new Request(
        `${endpointOrigin}/api/auth/oauth2/register`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "pi",
            redirect_uris: ["http://127.0.0.1:39679/callback"],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        },
      ));
      expect(registration.status).toBe(201);
      const client = z.object({
        client_id: z.string(),
        redirect_uris: z.array(z.string()),
        application_type: z.literal("native"),
        token_endpoint_auth_method: z.literal("none"),
      }).parse(await registration.json());
      expect(client.redirect_uris).toEqual(["http://127.0.0.1:39679/callback"]);

      const signIn = await demoAuth.api.signInEmail({
        body: {
          email: "deployment-admin@bayoudb.invalid",
          password: "mcp-live-password",
        },
        returnHeaders: true,
      });
      const cookie = signIn.headers.getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; ");
      const verifier = "demo-mcp-verifier-abcdefghijklmnopqrstuvwxyz0123456789";
      const authorization = new URL(`${endpointOrigin}/api/auth/oauth2/authorize`);
      authorization.search = new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: client.redirect_uris[0]!,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        scope: "queries:read",
        resource: `${endpointOrigin}/api/mcp`,
        state: "demo-mcp-state",
      }).toString();
      const { POST: login } = await import("../app/api/auth/login/route");
      for (const reauthenticate of [false, true]) {
        const url = new URL(authorization);
        if (reauthenticate) url.searchParams.set("prompt", "login");
        else url.searchParams.set("error", "display");
        const challenge = await demoAuth.handler(new Request(url, {
          headers: reauthenticate ? { cookie } : undefined,
        }));
        const redirect = new URL(challenge.headers.get("location")!, endpointOrigin);
        expect(redirect.pathname).toBe("/login");
        const response = await login(new Request(endpointOrigin + "/api/auth/login", {
          method: "POST",
          headers: { origin: endpointOrigin, "content-type": "application/json", ...(reauthenticate ? { cookie } : {}) },
          body: JSON.stringify({
            identifier: authEnvironment.BAYOU_ADMIN_USERNAME,
            password: authEnvironment.BAYOU_ADMIN_PASSWORD,
            oauth_query: redirect.search.slice(1),
          }),
        }));
        expect(response.status).toBe(200);
        expect(response.headers.get("set-cookie")).toBeTruthy();
        expect((await response.json()).url).toContain("/oauth/consent");
      }

      const authorize = await demoAuth.handler(new Request(authorization, {
        headers: { cookie },
      }));
      const consentLocation = authorize.headers.get("location");
      if (!consentLocation) throw new Error("Demo authorization did not reach consent");
      const consentQuery = new URL(
        consentLocation,
        authEnvironment.BAYOU_PUBLIC_URL,
      ).search.slice(1);
      const consent = await demoAuth.handler(new Request(
        `${endpointOrigin}/api/auth/oauth2/consent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
        },
      ));
      const callback = new URL(
        z.object({ url: z.string() }).parse(await consent.json()).url,
      );
      expect(callback.searchParams.get("iss")).toBe(
        `${endpointOrigin}/api/auth`,
      );
      expect(`${callback.origin}${callback.pathname}`).toBe(client.redirect_uris[0]!);
      expect(callback.searchParams.get("state")).toBe("demo-mcp-state");
      const code = callback.searchParams.get("code");
      expect(code).toBeTruthy();
      const token = await formRequest(demoAuth, "/oauth2/token", {
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: code!,
        code_verifier: verifier,
        redirect_uri: client.redirect_uris[0]!,
        resource: `${endpointOrigin}/api/mcp`,
      });
      expect(token.status).toBe(200);
      expect(await token.json()).toMatchObject({
        token_type: "Bearer",
        access_token: expect.any(String),
      });
    } finally {
      delete process.env.BAYOU_DEMO_MODE;
    }
  });

  test.each([
    { name: "localhost", redirect_uris: ["http://localhost:39679/callback"], type: "native" },
    { name: "IPv6 loopback", redirect_uris: ["http://[::1]:39679/callback"], type: "native" },
    { name: "multiple loopbacks", redirect_uris: ["http://127.0.0.1:39679/callback", "http://localhost:39679/callback"], type: "native" },
    { name: "explicit native", redirect_uris: ["http://127.0.0.1:39679/callback"], application_type: "native", type: "native" },
    { name: "remote HTTPS", redirect_uris: ["https://client.example/callback"], type: "web" },
  ])("demo registration accepts $name", async ({ name, redirect_uris, application_type, type }) => {
    process.env.BAYOU_DEMO_MODE = "1";
    try {
      const auth = createBayouAuth({ database });
      const response = await auth.handler(new Request(`${endpointOrigin}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: name, redirect_uris, application_type, token_endpoint_auth_method: "none" }),
      }));
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ application_type: type, redirect_uris });
    } finally {
      delete process.env.BAYOU_DEMO_MODE;
    }
  });

  test.each([
    { name: "explicit web loopback", redirect_uris: ["http://127.0.0.1:39679/callback"], application_type: "web" },
    { name: "remote HTTP", redirect_uris: ["http://client.example/callback"] },
    { name: "LAN HTTP", redirect_uris: ["http://192.168.1.10:39679/callback"] },
    { name: "mixed local and remote", redirect_uris: ["http://127.0.0.1:39679/callback", "https://client.example/callback"] },
    { name: "lookalike host", redirect_uris: ["http://localhost.example/callback"] },
    { name: "HTTPS loopback", redirect_uris: ["https://127.0.0.1:39679/callback"] },
    { name: "abbreviated IP", redirect_uris: ["http://127.1:39679/callback"] },
    { name: "credentials", redirect_uris: ["http://user@127.0.0.1:39679/callback"] },
    { name: "fragment", redirect_uris: ["http://127.0.0.1:39679/callback#fragment"] },
    { name: "empty redirects", redirect_uris: [] },
    { name: "malformed URI", redirect_uris: ["not-a-url"] },
    { name: "confidential client", redirect_uris: ["http://127.0.0.1:39679/callback"], token_endpoint_auth_method: "client_secret_basic" },
  ])("demo registration still rejects $name", async ({ name, ...metadata }) => {
    process.env.BAYOU_DEMO_MODE = "1";
    try {
      const auth = createBayouAuth({ database });
      const response = await auth.handler(new Request(`${endpointOrigin}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: name, token_endpoint_auth_method: "none", ...metadata }),
      }));
      expect(response.status).toBe(400);
    } finally {
      delete process.env.BAYOU_DEMO_MODE;
    }
  });

  test.each([undefined, "0", "true"])("CLI registration is disabled with demo mode %s", async (mode) => {
    if (mode === undefined) delete process.env.BAYOU_DEMO_MODE;
    else process.env.BAYOU_DEMO_MODE = mode;
    try {
      const auth = createBayouAuth({ database });
      const response = await auth.handler(new Request(`${endpointOrigin}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "pi",
          redirect_uris: ["http://127.0.0.1:39679/callback"],
          token_endpoint_auth_method: "none",
        }),
      }));
      expect(response.status).toBe(403);
    } finally {
      delete process.env.BAYOU_DEMO_MODE;
    }
  });
});
