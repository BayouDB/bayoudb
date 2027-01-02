import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";

import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource as safeFetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { constantTimeEqual, hashPassword, makeSignature, verifyPassword } from "better-auth/crypto";
import { jwt, organization } from "better-auth/plugins";
import { and, eq, gt, lt, sql } from "drizzle-orm";

import { getSystemDb, type Database, type DatabaseTransaction } from "../db/client";
import * as schema from "../db/schema";

type AuthDatabase = Database | DatabaseTransaction;

export const DEPLOYMENT_ADMIN_USER_ID = "deployment-admin";
export const DEPLOYMENT_ADMIN_EMAIL = "deployment-admin@bayoudb.invalid";
export const AUTH_BASE_PATH = "/api/auth";
export const MCP_PATH = "/api/mcp";
export const ALL_MCP_SCOPES = [
  "queries:read",
  "definitions:read",
  "definitions:write",
  "descriptors:read",
  "descriptors:write",
  "descriptor_samples:read",
  "unmatched_samples:read",
  "validation:write",
] as const;

export type McpScope = (typeof ALL_MCP_SCOPES)[number];

export const MCP_SCOPE_DESCRIPTIONS: Record<McpScope, string> = {
  "queries:read": "Query stored metric series.",
  "definitions:read": "Read metric definitions and namespaces.",
  "definitions:write": "Create and edit base and derived metric definitions.",
  "descriptors:read": "Read event descriptors.",
  "descriptors:write": "Create and edit event descriptors.",
  "descriptor_samples:read": "Inspect retained samples for a descriptor.",
  "unmatched_samples:read": "Inspect retained unmatched event samples.",
  "validation:write": "Publish one bounded event to validate metric collection.",
};

const DEMO_AUTHORIZATION_METADATA_PATHS: Record<string, true> = {
  [`${AUTH_BASE_PATH}/.well-known/oauth-authorization-server`]: true,
  [`/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`]: true,
};

export const ENV_PASSWORD_SENTINEL = "bayou-env-password-v1";
const DEFAULT_SESSION_SECONDS = 8 * 60 * 60;
const ACCESS_TOKEN_SECONDS = 5 * 60;
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;

export type BayouAuthDependencies = {
  database?: AuthDatabase;
  fetchClientMetadataResource?: ClientMetadataResourceFetch;
  accessTokenExpiresIn?: number;
  refreshTokenExpiresIn?: number;
};

export type BayouAuthConfig = {
  publicUrl: URL;
  secret: string;
  adminUsername: string;
  adminPassword: string;
  sessionSeconds: number;
  issuer: string;
  resource: string;
  jwksUrl: string;
};

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function readBayouAuthConfig(): BayouAuthConfig {
  const rawPublicUrl = requiredEnvironment("BAYOU_PUBLIC_URL");
  let publicUrl: URL;
  try {
    publicUrl = new URL(rawPublicUrl);
  } catch {
    throw new Error("BAYOU_PUBLIC_URL must be an absolute URL");
  }

  if (
    publicUrl.username ||
    publicUrl.password ||
    publicUrl.pathname !== "/" ||
    publicUrl.search ||
    publicUrl.hash
  ) {
    throw new Error("BAYOU_PUBLIC_URL must contain only an origin");
  }
  const loopback =
    publicUrl.hostname === "localhost" ||
    publicUrl.hostname === "127.0.0.1" ||
    publicUrl.hostname === "[::1]" ||
    publicUrl.hostname === "::1";
  const demoHttp = process.env.BAYOU_DEMO_MODE === "1" && publicUrl.protocol === "http:";
  if (publicUrl.protocol !== "https:" && !(publicUrl.protocol === "http:" && loopback) && !demoHttp) {
    throw new Error("BAYOU_PUBLIC_URL must use HTTPS except on loopback or in demo mode");
  }

  const secret = requiredEnvironment("BAYOU_AUTH_SECRET");
  if (Buffer.byteLength(secret) < 32) {
    throw new Error("BAYOU_AUTH_SECRET must contain at least 32 bytes");
  }

  const sessionRaw = process.env.BAYOU_SESSION_SECONDS?.trim() || String(DEFAULT_SESSION_SECONDS);
  const sessionSeconds = Number(sessionRaw);
  if (!Number.isSafeInteger(sessionSeconds) || sessionSeconds <= 0) {
    throw new Error("BAYOU_SESSION_SECONDS must be a positive integer");
  }

  const origin = publicUrl.origin;
  return {
    publicUrl,
    secret,
    adminUsername: requiredEnvironment("BAYOU_ADMIN_USERNAME"),
    adminPassword: requiredEnvironment("BAYOU_ADMIN_PASSWORD"),
    sessionSeconds,
    issuer: `${origin}${AUTH_BASE_PATH}`,
    resource: `${origin}${MCP_PATH}`,
    jwksUrl: `${origin}${AUTH_BASE_PATH}/jwks`,
  };
}

export async function omitDemoIssuerResponseRequirement(
  pathname: string,
  response: Response,
): Promise<Response> {
  if (
    process.env.BAYOU_DEMO_MODE !== "1" ||
    DEMO_AUTHORIZATION_METADATA_PATHS[pathname] !== true
  ) {
    return response;
  }

  const metadata: unknown = await response.clone().json().catch(() => undefined);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return response;
  }

  const {
    authorization_response_iss_parameter_supported: _issuerResponseSupported,
    ...rest
  } = metadata as Record<string, unknown>;
  return new Response(JSON.stringify(rest), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function passwordMatchesEnvironment(password: string, expectedPassword: string): boolean {
  const actual = createHash("sha256").update(password).digest();
  const expected = createHash("sha256").update(expectedPassword).digest();
  return timingSafeEqual(actual, expected);
}

function isHttpLoopbackRedirect(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

function requestsCreation(...prompts: unknown[]) {
  return prompts.flat().some((value) => typeof value === "string" && value.split(/\s+/).includes("create"));
}

export async function validateSignedOAuthQuery(
  value: unknown,
  secret: string,
): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) return undefined;
  const params = new URLSearchParams(value);
  if (requestsCreation(params.getAll("prompt"))) return undefined;
  const signatures = params.getAll("sig");
  const expiry = Number(params.get("exp"));
  const signature = signatures[0];
  if (
    signatures.length !== 1 ||
    !signature ||
    !Number.isFinite(expiry) ||
    expiry * 1000 < Date.now()
  ) return undefined;
  params.delete("sig");
  // Use the provider's ordinal ordering, independent of the server locale.
  const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
  const canonical = new URLSearchParams(
    [...params.entries()].sort(([keyA, valueA], [keyB, valueB]) =>
      keyA === keyB ? compare(valueA, valueB) : compare(keyA, keyB)),
  ).toString();
  const expected = await makeSignature(canonical, secret);
  return constantTimeEqual(signature, expected) ? value : undefined;
}

function sessionHooks(database: AuthDatabase): NonNullable<BetterAuthOptions["databaseHooks"]> {
  return {
    session: {
      create: {
        before: async (createdSession) => {
          const rows = await database
            .select({ disabledAt: schema.user.disabledAt, sessionGeneration: schema.user.sessionGeneration })
            .from(schema.user)
            .where(eq(schema.user.id, createdSession.userId))
            .limit(1);
          const state = rows[0];
          if (!state || state.disabledAt) return false;
          const memberships = await database.select({ organizationId: schema.member.organizationId })
            .from(schema.member).where(eq(schema.member.userId, createdSession.userId))
            .orderBy(schema.member.createdAt, schema.member.organizationId);
          const requested = createdSession.activeOrganizationId;
          const tenantId = typeof requested === "string"
            ? memberships.find((m) => m.organizationId === requested)?.organizationId
            : memberships[0]?.organizationId;
          if (!tenantId) return false;
          return {
            data: {
              ...createdSession,
              activeOrganizationId: tenantId,
              userSessionGeneration: state.sessionGeneration,
            },
          };
        },
        after: async (createdSession) => {
          const [membership] = await database.select({ id: schema.member.id }).from(schema.member)
            .where(and(eq(schema.member.userId, createdSession.userId), eq(schema.member.organizationId, String(createdSession.activeOrganizationId)))).limit(1);
          if (!membership) throw new APIError("FORBIDDEN", { message: "Organization membership required" });
          const authenticatedAt = new Date();
          const expiry = new Date(createdSession.expiresAt);
          const refreshFloor = new Date(authenticatedAt.getTime() + REFRESH_TOKEN_SECONDS * 1000);
          const lineageExpiry = expiry > refreshFloor ? expiry : refreshFloor;
          const generation = typeof createdSession.userSessionGeneration === "number"
            ? createdSession.userSessionGeneration
            : 1;
          await database
            .insert(schema.oauthSessionLineage)
            .values({
              sessionId: createdSession.id,
              tenantId: String(createdSession.activeOrganizationId),
              membershipId: membership.id,
              userId: createdSession.userId,
              sessionGeneration: generation,
              authenticatedAt,
              expiresAt: lineageExpiry,
            })
            .onConflictDoUpdate({
              target: schema.oauthSessionLineage.sessionId,
              set: {
                userId: createdSession.userId,
                sessionGeneration: generation,
                authenticatedAt,
                expiresAt: lineageExpiry,
              },
            });
          await database
            .delete(schema.oauthSessionLineage)
            .where(lt(schema.oauthSessionLineage.expiresAt, authenticatedAt));
        },
      },
    },
  };
}

function createBayouAuthOptions(
  database: AuthDatabase,
  config: BayouAuthConfig,
  dependencies: BayouAuthDependencies,
): BetterAuthOptions {
  const allowDemoClientRegistration = process.env.BAYOU_DEMO_MODE === "1";
  return {
    appName: "BayouDB",
    baseURL: config.publicUrl.origin,
    basePath: AUTH_BASE_PATH,
    secret: config.secret,
    trustedOrigins: [config.publicUrl.origin],
    database: drizzleAdapter(database, {
      provider: "pg",
      schema,
    }),
    session: {
      expiresIn: config.sessionSeconds,
      additionalFields: {
        userSessionGeneration: {
          type: "number",
          required: true,
          returned: true,
          input: false,
          defaultValue: 1,
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      autoSignIn: false,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      password: {
        hash: hashPassword,
        verify: async ({ hash, password }) =>
          hash === ENV_PASSWORD_SENTINEL
            ? passwordMatchesEnvironment(password, config.adminPassword)
            : verifyPassword({ hash, password }),
        },
      },
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (
          allowDemoClientRegistration &&
          context.path === "/oauth2/register" &&
          context.body?.application_type === undefined &&
          context.body?.token_endpoint_auth_method === "none" &&
          Array.isArray(context.body?.redirect_uris) &&
          context.body.redirect_uris.length > 0 &&
          context.body.redirect_uris.every(isHttpLoopbackRedirect)
        ) {
          // CLI clients may omit their native type. Keep Better Auth's full
          // metadata/redirect validation, including raw host spelling checks.
          return { context: { body: { ...context.body, application_type: "native" } } };
        }
        if (context.path !== "/oauth2/authorize") return;
        const prompts = new URL(context.request?.url ?? config.publicUrl).searchParams.getAll("prompt");
        if (requestsCreation(prompts, context.query?.prompt, context.body?.prompt)) {
          throw new APIError("BAD_REQUEST", {
            error: "invalid_request",
            message: "OAuth account creation is not supported",
          });
        }
        // The provider takes initial POST parameters from the form. Internal
        // continuations carry the original login request and a parsed query.
        const form = context.request?.method === "POST" &&
          new URL(context.request.url).pathname.replace(/\/+$/, "").endsWith("/oauth2/authorize");
        const resource = form ? context.body?.resource : context.query?.resource;
        if (resource !== config.resource ||
            (context.query?.resource !== undefined && context.query.resource !== config.resource)) {
          throw new APIError("BAD_REQUEST", {
            message: "OAuth authorization requires the canonical MCP resource",
          });
        }
      }),
    },
    databaseHooks: sessionHooks(database),
    plugins: [
      {
        id: "bayou-authorization-form",
        async onRequest(request) {
          const url = new URL(request.url);
          if (request.method !== "POST" || url.pathname.replace(/\/+$/, "") !== AUTH_BASE_PATH + "/oauth2/authorize") return;
          // Read all form entries before better-call collapses repeated keys.
          const form = await request.clone().formData().catch(() => null);
          const resources = form?.getAll("resource") ?? [];
          if (resources.length !== 1 || resources[0] !== config.resource ||
              url.searchParams.getAll("resource").some((value) => value !== config.resource) ||
              requestsCreation(form?.getAll("prompt"))) {
            return { response: Response.json({ error: "invalid_request" }, { status: 400 }) };
          }
        },
      },
      organization({ allowUserToCreateOrganization: false }),
      jwt(),
      mcp({
        loginPage: "/login",
        consentPage: "/oauth/consent",
        postLogin: {
          page: "/oauth/consent",
          shouldRedirect: async () => false,
          consentReferenceId: async ({ user, session }) => {
            const tenantId = session.activeOrganizationId;
            if (typeof tenantId !== "string") throw new APIError("FORBIDDEN", { message: "Organization required" });
            const [membership] = await database.select({ id: schema.member.id }).from(schema.member)
              .where(and(eq(schema.member.userId, user.id), eq(schema.member.organizationId, tenantId))).limit(1);
            if (!membership) throw new APIError("FORBIDDEN", { message: "Organization membership required" });
            return membership.id;
          },
        },
        resource: config.resource,
        allowInsecureHttp: allowDemoClientRegistration,
        scopes: [...ALL_MCP_SCOPES, "offline_access"],
        accessTokenExpiresIn: dependencies.accessTokenExpiresIn ?? ACCESS_TOKEN_SECONDS,
        refreshTokenExpiresIn: dependencies.refreshTokenExpiresIn ?? REFRESH_TOKEN_SECONDS,
        extensions: [{
          claims: {
            accessToken: async ({ user, sessionId, referenceId }) => {
              if (
                !user
                || typeof user.id !== "string"
                || typeof sessionId !== "string"
                || !sessionId
              ) {
                return {};
              }
              const now = new Date();
              const refreshFloor = new Date(
                now.getTime() + (dependencies.refreshTokenExpiresIn ?? REFRESH_TOKEN_SECONDS) * 1000,
              );
              const [lineage] = await database
                .update(schema.oauthSessionLineage)
                .set({
                  expiresAt: sql`GREATEST(${schema.oauthSessionLineage.expiresAt}, ${refreshFloor.toISOString()})`,
                })
                .where(and(
                  eq(schema.oauthSessionLineage.sessionId, sessionId),
                  eq(schema.oauthSessionLineage.userId, user.id),
                  gt(schema.oauthSessionLineage.expiresAt, now),
                ))
                .returning({
                  sessionGeneration: schema.oauthSessionLineage.sessionGeneration,
                  tenantId: schema.oauthSessionLineage.tenantId,
                  membershipId: schema.oauthSessionLineage.membershipId,
                });
              return lineage && lineage.membershipId === referenceId && Number.isSafeInteger(lineage.sessionGeneration) && lineage.sessionGeneration > 0
                ? { bayou_session_generation: lineage.sessionGeneration, bayou_tenant_id: lineage.tenantId, bayou_membership_id: lineage.membershipId }
                : {};
            },
          },
        }],
        allowDynamicClientRegistration: allowDemoClientRegistration,
        allowUnauthenticatedClientRegistration: allowDemoClientRegistration,
      }),
      cimd({
        fetchClientMetadataResource:
          dependencies.fetchClientMetadataResource ?? safeFetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  };
}

export function createBayouSessionAuth(database: Database = getSystemDb()) {
  const config = readBayouAuthConfig();
  return betterAuth(createBayouAuthOptions(database, config, {}));
}

export function createBayouAuth(dependencies: BayouAuthDependencies = {}) {
  const config = readBayouAuthConfig();
  const database = dependencies.database ?? getSystemDb();
  return betterAuth(createBayouAuthOptions(database, config, dependencies));
}
