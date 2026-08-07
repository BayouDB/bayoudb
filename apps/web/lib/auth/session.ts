import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";
import { headers as nextHeaders } from "next/headers";

import { DEPLOYMENT_ADMIN_USER_ID } from "./better-auth";
import { getSessionAuth } from "./runtime";
import { ApplicationError } from "../errors/application-error";

export type Capability =
  | "descriptors:read"
  | "descriptors:write"
  | "definitions:read"
  | "definitions:write"
  | "ingestion_keys:read"
  | "ingestion_keys:write"
  | "validation:write"
  | "descriptor_samples:read"
  | "unmatched_samples:read"
  | "sampling:write"
  | "ai_settings:write"
  | "suggestions:read"
  | "suggestions:write"
  | "queries:read";

export type Principal = {
  subject: string;
  capabilities: readonly Capability[];
  expiresAt: Date;
};

export const ADMIN_CAPABILITIES: readonly Capability[] = [
  "descriptors:read",
  "descriptors:write",
  "definitions:read",
  "definitions:write",
  "ingestion_keys:read",
  "ingestion_keys:write",
  "validation:write",
  "descriptor_samples:read",
  "unmatched_samples:read",
  "sampling:write",
  "ai_settings:write",
  "suggestions:read",
  "suggestions:write",
  "queries:read",
];

export type BrowserAuthSession = {
  user: { id: string };
  session: { expiresAt: Date | string };
};

export type ReadBrowserAuthSession = (headers: Headers) => Promise<BrowserAuthSession | null>;

async function requestHeaders(request?: Request): Promise<Headers> {
  return request ? new Headers(request.headers) : new Headers(await nextHeaders());
}

function hasSessionCookie(headers: Headers): boolean {
  const cookie = headers.get("cookie");
  return cookie !== null && /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/.test(cookie);
}

async function principalFromHeaders(
  readSession: ReadBrowserAuthSession,
  requestHeaders: Headers,
): Promise<Principal | null> {
  const authSession = await readSession(requestHeaders);
  if (!authSession || authSession.user.id !== DEPLOYMENT_ADMIN_USER_ID) return null;

  const expiresAt = new Date(authSession.session.expiresAt);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) return null;
  return {
    subject: DEPLOYMENT_ADMIN_USER_ID,
    capabilities: ADMIN_CAPABILITIES,
    expiresAt,
  };
}

export async function getSessionUsing(
  readSession: ReadBrowserAuthSession,
  request?: Request,
): Promise<Principal | null> {
  return principalFromHeaders(readSession, await requestHeaders(request));
}

export async function getSession(request?: Request): Promise<Principal | null> {
  const headers = await requestHeaders(request);
  if (!hasSessionCookie(headers)) return null;
  const auth = getSessionAuth();
  return principalFromHeaders(
    (requestHeaders) => auth.api.getSession({ headers: requestHeaders }),
    headers,
  );
}

export async function requireSessionUsing(
  readSession: ReadBrowserAuthSession,
  request?: Request,
  capability?: Capability,
): Promise<Principal> {
  const principal = await getSessionUsing(readSession, request);
  if (!principal) throw new ApplicationError("unauthenticated", "Authentication required");
  if (capability && !principal.capabilities.includes(capability)) {
    throw new ApplicationError("forbidden", "Capability required");
  }
  return principal;
}

export async function requireSession(
  request?: Request,
  capability?: Capability,
): Promise<Principal> {
  const headers = await requestHeaders(request);
  if (!hasSessionCookie(headers)) {
    throw new ApplicationError("unauthenticated", "Authentication required");
  }
  const auth = getSessionAuth();
  const principal = await principalFromHeaders(
    (requestHeaders) => auth.api.getSession({ headers: requestHeaders }),
    headers,
  );
  if (!principal) throw new ApplicationError("unauthenticated", "Authentication required");
  if (capability && !principal.capabilities.includes(capability)) {
    throw new ApplicationError("forbidden", "Capability required");
  }
  return principal;
}

export function verifyAdminCredential(username: unknown, password: unknown): boolean {
  const expectedUsername = process.env.BAYOU_ADMIN_USERNAME;
  const expectedPassword = process.env.BAYOU_ADMIN_PASSWORD;
  if (!expectedUsername || !expectedPassword || typeof username !== "string" || typeof password !== "string") {
    return false;
  }
  const actual = createHash("sha256").update(`${username}\0${password}`).digest();
  const expected = createHash("sha256").update(`${expectedUsername}\0${expectedPassword}`).digest();
  return timingSafeEqual(actual, expected);
}
