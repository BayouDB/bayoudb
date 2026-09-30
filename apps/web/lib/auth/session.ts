import "server-only";

import { headers as nextHeaders } from "next/headers";

import { getSystemDb, type Database } from "../db/client";
import {
  loadBrowserPrincipalUsing,
  type BrowserAuthSession,
  type BrowserPrincipal,
  type NamespaceAccess,
  type QueryKeyPrincipal,
  type RoleGrant,
  type UserPrincipal,
} from "../db/access-control";
import { ApplicationError } from "../errors/application-error";
import { getSessionAuth } from "./runtime";

export type {
  BrowserAuthSession,
  BrowserPrincipal,
  NamespaceAccess,
  QueryKeyPrincipal,
  RoleGrant,
  UserPrincipal,
} from "../db/access-control";
export type { ControlPermission, NamespacePermission } from "./authorization";

export type ReadBrowserAuthSession = (headers: Headers) => Promise<BrowserAuthSession | null>;

async function requestHeaders(request?: Request): Promise<Headers> {
  return request ? new Headers(request.headers) : new Headers(await nextHeaders());
}

function hasSessionCookie(requestHeaders: Headers): boolean {
  const cookie = requestHeaders.get("cookie");
  return cookie !== null && /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/.test(cookie);
}

async function principalFromHeaders(
  readSession: ReadBrowserAuthSession,
  requestHeaders: Headers,
  database?: Database,
): Promise<BrowserPrincipal | null> {
  const authSession = await readSession(requestHeaders);
  if (!authSession) return null;
  return loadBrowserPrincipalUsing(database ?? getSystemDb(), authSession);
}

export async function getSessionUsing(
  readSession: ReadBrowserAuthSession,
  request?: Request,
  database?: Database,
): Promise<BrowserPrincipal | null> {
  return principalFromHeaders(readSession, await requestHeaders(request), database);
}

export async function getSession(request?: Request): Promise<BrowserPrincipal | null> {
  const requestHeadersValue = await requestHeaders(request);
  if (!hasSessionCookie(requestHeadersValue)) return null;
  const auth = getSessionAuth();
  return principalFromHeaders(
    (headersValue) => auth.api.getSession({ headers: headersValue }) as Promise<BrowserAuthSession | null>,
    requestHeadersValue,
  );
}

export async function requireAuthenticatedSessionUsing(
  readSession: ReadBrowserAuthSession,
  request?: Request,
  database?: Database,
): Promise<BrowserPrincipal> {
  const principal = await getSessionUsing(readSession, request, database);
  if (!principal) throw new ApplicationError("unauthenticated", "Authentication required");
  return principal;
}

export async function requireAuthenticatedSession(request?: Request): Promise<BrowserPrincipal> {
  const principal = await getSession(request);
  if (!principal) throw new ApplicationError("unauthenticated", "Authentication required");
  return principal;
}

export async function requireSessionUsing(
  readSession: ReadBrowserAuthSession,
  request?: Request,
  database?: Database,
): Promise<BrowserPrincipal> {
  const principal = await requireAuthenticatedSessionUsing(readSession, request, database);
  if (principal.passwordChangeRequired) {
    throw new ApplicationError("password_change_required", "Password change required");
  }
  return principal;
}

export async function requireSession(request?: Request): Promise<BrowserPrincipal> {
  const principal = await requireAuthenticatedSession(request);
  if (principal.passwordChangeRequired) {
    throw new ApplicationError("password_change_required", "Password change required");
  }
  return principal;
}
