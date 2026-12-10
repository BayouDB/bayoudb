import { requireMcpAuth } from "@better-auth/mcp";
import { createInsufficientScopeError } from "@better-auth/core/oauth2";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { and, eq } from "drizzle-orm";

import { getAuth } from "@/lib/auth/runtime";
import { ALL_MCP_SCOPES, readBayouAuthConfig } from "@/lib/auth/better-auth";
import { loadUserPrincipalUsing } from "@/lib/db/access-control";
import { getSystemDb } from "@/lib/db/client";
import { member, user } from "@/lib/db/schema";
import { createBayouMcpServer } from "@/lib/mcp/server";
import { requiredMcpToolScope } from "@/lib/mcp/tools/scopes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function singleton<T>(create: () => T) {
  let value: T | undefined;
  return () => {
    value ??= create();
    return value;
  };
}

export function createMcpTransportHandler(legacy: "stateless" | "reject") {
  return createMcpHandler(
    () => createBayouMcpServer(),
    { legacy },
  );
}

const mcpHandler = createMcpTransportHandler(
  process.env.BAYOU_DEMO_MODE === "1" ? "stateless" : "reject",
);

function rejectedRequest(
  message: string,
  status = 403,
  code: string | number = -32000,
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    },
    {
      status,
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}

function validateOriginAndHost(request: Request, resource: URL): Response | null {
  if (request.headers.get("host") !== resource.host) {
    return rejectedRequest("Host is not allowed");
  }
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== resource.origin) {
    return rejectedRequest("Origin is not allowed");
  }
  return null;
}

function bearerToken(request: Request): string {
  const authorization = request.headers.get("authorization") ?? "";
  return authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
}

function scopesFromClaim(value: unknown): string[] {
  if (typeof value === "string") return value.split(" ").filter(Boolean);
  return Array.isArray(value) ? value.filter((scope): scope is string => typeof scope === "string") : [];
}


async function requiredScopeFromRequest(request: Request): Promise<string | null> {
  try {
    const body: unknown = await request.clone().json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const message = body as {
      method?: unknown;
      params?: { name?: unknown; arguments?: unknown };
    };
    return message.method === "tools/call"
      ? requiredMcpToolScope(message.params?.name, message.params?.arguments)
      : null;
  } catch {
    return null;
  }
}
function createProtectedMcpEndpoint() {
  const config = readBayouAuthConfig();
  const resource = new URL(config.resource);
  // Host and Origin rejections must not initialize auth or touch the database.
  const getHandler = singleton(() => requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      const subject = claims.sub;
      const generation = claims.bayou_session_generation;
      const tenantId = claims.bayou_tenant_id;
      const membershipId = claims.bayou_membership_id;
      if (
        typeof membershipId !== "string" || !membershipId || typeof tenantId !== "string" || !tenantId || typeof subject !== "string"
        || !subject
        || typeof generation !== "number"
        || !Number.isSafeInteger(generation)
        || generation <= 0
      ) {
        return rejectedRequest("Access token subject or session generation is invalid", 401);
      }
      const database = getSystemDb();
      const [currentUser] = await database
        .select({ sessionGeneration: user.sessionGeneration })
        .from(user)
        .where(eq(user.id, subject))
        .limit(1);
      if (!currentUser || currentUser.sessionGeneration !== generation) {
        return rejectedRequest("Access token session generation is stale", 401);
      }
      const [membership] = await database.select({ id: member.id }).from(member)
        .where(and(eq(member.id, membershipId), eq(member.userId, subject), eq(member.organizationId, tenantId))).limit(1);
      if (!membership) return rejectedRequest("Organization membership has been revoked", 401);
      const principal = await loadUserPrincipalUsing(database, subject, tenantId);
      if (!principal) return rejectedRequest("Access token subject is invalid", 401);
      if (principal.passwordChangeRequired) {
        return rejectedRequest("Password change required", 403, "password_change_required");
      }
      const clientId = claims.client_id ?? claims.azp;
      if (typeof clientId !== "string" || !clientId) {
        return rejectedRequest("Access token has no client identifier", 401);
      }
      const scopes = scopesFromClaim(claims.scope);
      const requiredScope = await requiredScopeFromRequest(request);
      if (requiredScope && !scopes.includes(requiredScope)) {
        throw createInsufficientScopeError([requiredScope]);
      }
      const authInfo: AuthInfo = {
        token: bearerToken(request),
        clientId,
        scopes,
        expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
        resource,
        extra: { subject, principal },
      };
      return mcpHandler.fetch(request, { authInfo });
    },
    {
      resource: config.resource,
      allowInsecureHttp: process.env.BAYOU_DEMO_MODE === "1",
      issuer: config.issuer,
      jwksUrl: config.jwksUrl,
      challengeScopes: ALL_MCP_SCOPES,
    },
  ));
  return { resource, getHandler };
}

const getProtectedMcpEndpoint = singleton(createProtectedMcpEndpoint);

async function privateNoStore(responsePromise: Promise<Response>): Promise<Response> {
  const response = await responsePromise;
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function POST(request: Request): Promise<Response> {
  const endpoint = getProtectedMcpEndpoint();
  const rejected = validateOriginAndHost(request, endpoint.resource);
  return rejected
    ? Promise.resolve(rejected)
    : privateNoStore(endpoint.getHandler()(request));
}
