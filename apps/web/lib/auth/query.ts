import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";

import { ApplicationError } from "../errors/application-error";
import {
  requireSession,
  requireSessionUsing,
  type Principal,
  type ReadBrowserAuthSession,
} from "./session";

const QUERY_KEY = /^byq_[A-Za-z0-9_-]{43}$/;

function machinePrincipal(request: Request): Principal | null {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return null;
  const key = authorization.slice(7);
  if (!QUERY_KEY.test(key)) throw new ApplicationError("unauthenticated", "Authentication required");
  const digest = createHash("sha256").update(key).digest();
  const configured = (process.env.BAYOU_QUERY_KEY_SHA256 ?? "").split(",").map((item) => item.trim()).filter((item) => /^[0-9a-f]{64}$/.test(item));
  const accepted = configured.some((hex) => timingSafeEqual(digest, Buffer.from(hex, "hex")));
  if (!accepted) throw new ApplicationError("unauthenticated", "Authentication required");
  return { subject: `query-key:${digest.toString("hex").slice(0, 12)}`, capabilities: ["queries:read"], expiresAt: new Date(8640000000000000) };
}

function authorizeMachineRequest(request: Request): Principal | undefined {
  if (!request.headers.has("authorization")) return undefined;
  const principal = machinePrincipal(request);
  if (!principal) throw new ApplicationError("unauthenticated", "Authentication required");
  return principal;
}

export async function authorizeQueryRequestUsing(
  readSession: ReadBrowserAuthSession,
  request: Request,
): Promise<Principal> {
  const machine = authorizeMachineRequest(request);
  if (machine) return machine;
  return requireSessionUsing(readSession, request, "queries:read");
}

export async function authorizeQueryRequest(request: Request): Promise<Principal> {
  const machine = authorizeMachineRequest(request);
  if (machine) return machine;
  return requireSession(request, "queries:read");
}
