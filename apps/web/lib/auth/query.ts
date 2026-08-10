import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";

import { ApplicationError } from "../errors/application-error";
import {
  requireSession,
  requireSessionUsing,
  type ReadBrowserAuthSession,
  type UserPrincipal,
} from "./session";
import type { Database } from "../db/client";
import type { QueryKeyPrincipal } from "../db/access-control";

const QUERY_KEY = /^byq_[A-Za-z0-9_-]{43}$/;

export type QueryPrincipal = UserPrincipal | QueryKeyPrincipal;

export function isQueryKeyPrincipal(principal: QueryPrincipal): principal is QueryKeyPrincipal {
  return principal.kind === "query_key";
}

function machinePrincipal(request: Request): QueryKeyPrincipal | null {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return null;
  const key = authorization.slice(7);
  if (!QUERY_KEY.test(key)) throw new ApplicationError("unauthenticated", "Authentication required");
  const digest = createHash("sha256").update(key).digest();
  const configured = (process.env.BAYOU_QUERY_KEY_SHA256 ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => /^[0-9a-f]{64}$/.test(item));
  const accepted = configured.some((hex) => timingSafeEqual(digest, Buffer.from(hex, "hex")));
  if (!accepted) throw new ApplicationError("unauthenticated", "Authentication required");
  return {
    kind: "query_key",
    subject: `query-key:${digest.toString("hex").slice(0, 12)}`,
    permission: "queries:read",
    namespaceAccess: { kind: "all" },
  };
}

function authorizeMachineRequest(request: Request): QueryKeyPrincipal | undefined {
  if (!request.headers.has("authorization")) return undefined;
  const principal = machinePrincipal(request);
  if (!principal) throw new ApplicationError("unauthenticated", "Authentication required");
  return principal;
}

export async function authorizeQueryRequestUsing(
  readSession: ReadBrowserAuthSession,
  request: Request,
  database?: Database,
): Promise<QueryPrincipal> {
  const machine = authorizeMachineRequest(request);
  if (machine) return machine;
  return requireSessionUsing(readSession, request, database);
}

export async function authorizeQueryRequest(request: Request): Promise<QueryPrincipal> {
  const machine = authorizeMachineRequest(request);
  if (machine) return machine;
  return requireSession(request);
}
