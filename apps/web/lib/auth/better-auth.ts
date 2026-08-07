import "server-only";

import { timingSafeEqual, createHash } from "node:crypto";

import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource as safeFetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt } from "better-auth/plugins";

import { getDb, type Database } from "../db/client";
import * as schema from "../db/schema";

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
  "sampling:write",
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
  "sampling:write": "Change retained-event sampling settings.",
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

type BayouAuthDependencies = {
  database?: Database;
  fetchClientMetadataResource?: ClientMetadataResourceFetch;
  allowBootstrapSignUp?: boolean;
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
  if (publicUrl.protocol !== "https:" && !(publicUrl.protocol === "http:" && loopback)) {
    throw new Error("BAYOU_PUBLIC_URL must use HTTPS except on a loopback host");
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
    process.env.BAYOU_DEMO_MODE !== "1"
    || DEMO_AUTHORIZATION_METADATA_PATHS[pathname] !== true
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

export function createBayouSessionAuth(database: Database = getDb()) {
  const config = readBayouAuthConfig();
  return betterAuth({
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
    },
  });
}

export function createBayouAuth(dependencies: BayouAuthDependencies = {}) {
  const config = readBayouAuthConfig();
  const allowDemoClientRegistration = process.env.BAYOU_DEMO_MODE === "1";
  const allowBootstrapSignUp = dependencies.allowBootstrapSignUp === true;

  return betterAuth({
    appName: "BayouDB",
    baseURL: config.publicUrl.origin,
    basePath: AUTH_BASE_PATH,
    secret: config.secret,
    trustedOrigins: [config.publicUrl.origin],
    database: drizzleAdapter(dependencies.database ?? getDb(), {
      provider: "pg",
      schema,
    }),
    session: {
      expiresIn: config.sessionSeconds,
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: !allowBootstrapSignUp,
      autoSignIn: false,
      password: {
        hash: async () => ENV_PASSWORD_SENTINEL,
        verify: async ({ hash, password }) =>
          hash === ENV_PASSWORD_SENTINEL && passwordMatchesEnvironment(password, config.adminPassword),
      },
    },
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (context.path !== "/oauth2/authorize") return;
        if (context.query?.resource !== config.resource) {
          throw new APIError("BAD_REQUEST", {
            message: "OAuth authorization requires the canonical MCP resource",
          });
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: {
              ...user,
              id: DEPLOYMENT_ADMIN_USER_ID,
              email: DEPLOYMENT_ADMIN_EMAIL,
              name: "Deployment administrator",
            },
          }),
        },
      },
    },
    plugins: [
      jwt(),
      mcp({
        loginPage: "/login",
        consentPage: "/oauth/consent",
        resource: config.resource,
        scopes: [...ALL_MCP_SCOPES, "offline_access"],
        accessTokenExpiresIn: dependencies.accessTokenExpiresIn ?? ACCESS_TOKEN_SECONDS,
        refreshTokenExpiresIn: dependencies.refreshTokenExpiresIn ?? REFRESH_TOKEN_SECONDS,
        allowDynamicClientRegistration: allowDemoClientRegistration,
        allowUnauthenticatedClientRegistration: allowDemoClientRegistration,
      }),
      cimd({
        fetchClientMetadataResource:
          dependencies.fetchClientMetadataResource ?? safeFetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}
