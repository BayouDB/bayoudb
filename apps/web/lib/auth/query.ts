import "server-only";

import { authorizeQueryKey } from "./query-key";
import {
  requireSession,
  requireSessionUsing,
  type ReadBrowserAuthSession,
  type UserPrincipal,
} from "./session";
import type { Database } from "../db/client";
import type { QueryKeyPrincipal } from "../db/access-control";

export type QueryPrincipal = UserPrincipal | QueryKeyPrincipal;

export function isQueryKeyPrincipal(principal: QueryPrincipal): principal is QueryKeyPrincipal {
  return principal.kind === "query_key";
}

async function authorizeMachineRequest(request: Request, database?: Database): Promise<QueryKeyPrincipal | undefined> {
  if (!request.headers.has("authorization")) return undefined;
  return authorizeQueryKey(request.headers.get("authorization")!, database);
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
