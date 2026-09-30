import "server-only";

import { createHash } from "node:crypto";

import { ApplicationError } from "../errors/application-error";
import {
  requireSession,
  requireSessionUsing,
  type ReadBrowserAuthSession,
  type UserPrincipal,
} from "./session";
import { getSystemDb, type Database } from "../db/client";
import { and, eq, isNull } from "drizzle-orm";
import { queryApiKeys } from "../db/schema";
import type { QueryKeyPrincipal } from "../db/access-control";

const QUERY_KEY = /^byq_[A-Za-z0-9_-]{43}$/;

export type QueryPrincipal = UserPrincipal | QueryKeyPrincipal;

export function isQueryKeyPrincipal(principal: QueryPrincipal): principal is QueryKeyPrincipal {
  return principal.kind === "query_key";
}

async function machinePrincipal(request: Request, database: Database): Promise<QueryKeyPrincipal | null> {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return null;
  const key = authorization.slice(7);
  if (!QUERY_KEY.test(key)) throw new ApplicationError("unauthenticated", "Authentication required");
  const digest = createHash("sha256").update(key).digest();
  const [accepted] = await database.select({ id: queryApiKeys.id, tenantId: queryApiKeys.tenantId })
    .from(queryApiKeys).where(and(eq(queryApiKeys.sha256, digest.toString("hex")), isNull(queryApiKeys.revokedAt))).limit(1);
  if (!accepted) throw new ApplicationError("unauthenticated", "Authentication required");
  return {
    kind: "query_key",
    tenantId: accepted.tenantId,
    subject: `query-key:${digest.toString("hex").slice(0, 12)}`,
    permission: "queries:read",
    namespaceAccess: { kind: "all" },
  };
}

async function authorizeMachineRequest(request: Request, database?: Database): Promise<QueryKeyPrincipal | undefined> {
  if (!request.headers.has("authorization")) return undefined;
  const principal = await machinePrincipal(request, database ?? getSystemDb());
  if (!principal) throw new ApplicationError("unauthenticated", "Authentication required");
  return principal;
}

export async function authorizeQueryRequestUsing(
  readSession: ReadBrowserAuthSession,
  request: Request,
  database?: Database,
): Promise<QueryPrincipal> {
  const machine = await authorizeMachineRequest(request, database);
  if (machine) return machine;
  return requireSessionUsing(readSession, request, database);
}

export async function authorizeQueryRequest(request: Request): Promise<QueryPrincipal> {
  const machine = await authorizeMachineRequest(request);
  if (machine) return machine;
  return requireSession(request);
}
