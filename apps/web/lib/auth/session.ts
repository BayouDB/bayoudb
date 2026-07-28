import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { SignJWT, jwtVerify } from "jose";

import { ApplicationError } from "../errors/application-error";

export const SESSION_COOKIE = "bayou_session";
export const SESSION_TTL_SECONDS = 8 * 60 * 60;

export type Capability =
  | "descriptors:read"
  | "descriptors:write"
  | "definitions:read"
  | "definitions:write"
  | "ingestion_keys:read"
  | "ingestion_keys:write"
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

const ADMIN_CAPABILITIES: readonly Capability[] = [
  "descriptors:read",
  "descriptors:write",
  "definitions:read",
  "definitions:write",
  "ingestion_keys:read",
  "ingestion_keys:write",
  "descriptor_samples:read",
  "unmatched_samples:read",
  "sampling:write",
  "ai_settings:write",
  "suggestions:read",
  "suggestions:write",
  "queries:read",
];

function sessionKey(): Uint8Array {
  const secret = process.env.BAYOU_SESSION_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) {
    throw new Error("BAYOU_SESSION_SECRET must contain at least 32 bytes");
  }
  return new TextEncoder().encode(secret);
}

export async function createSessionToken(now = new Date()): Promise<string> {
  return new SignJWT({ capabilities: ADMIN_CAPABILITIES })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject("deployment-admin")
    .setIssuedAt(Math.floor(now.getTime() / 1000))
    .setExpirationTime(Math.floor(now.getTime() / 1000) + SESSION_TTL_SECONDS)
    .sign(sessionKey());
}

export async function sessionFromToken(token: string | undefined): Promise<Principal | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionKey(), { algorithms: ["HS256"] });
    if (
      payload.sub !== "deployment-admin" ||
      typeof payload.exp !== "number" ||
      !Array.isArray(payload.capabilities) ||
      !payload.capabilities.every((item) => ADMIN_CAPABILITIES.includes(item as Capability))
    ) {
      return null;
    }
    return {
      subject: payload.sub,
      capabilities: payload.capabilities as Capability[],
      expiresAt: new Date(payload.exp * 1000),
    };
  } catch {
    return null;
  }
}

function requestCookie(request: Request): string | undefined {
  const header = request.headers.get("cookie");
  for (const part of header?.split(";") ?? []) {
    const [name, ...value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return decodeURIComponent(value.join("="));
  }
  return undefined;
}

export async function getSession(request?: Request): Promise<Principal | null> {
  const token = request
    ? requestCookie(request)
    : (await cookies()).get(SESSION_COOKIE)?.value;
  return sessionFromToken(token);
}

export async function requireSession(
  request?: Request,
  capability?: Capability,
): Promise<Principal> {
  const principal = await getSession(request);
  if (!principal) throw new ApplicationError("unauthenticated", "Authentication required");
  if (capability && !principal.capabilities.includes(capability)) {
    throw new ApplicationError("forbidden", "Capability required");
  }
  return principal;
}

export function sessionCookieOptions(expires: Date) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    expires,
    priority: "high" as const,
  };
}

export function verifyAdminCredential(username: unknown, password: unknown): boolean {
  const expectedUsername = process.env.BAYOU_ADMIN_USERNAME;
  const expectedPassword = process.env.BAYOU_ADMIN_PASSWORD;
  if (!expectedUsername || !expectedPassword || typeof username !== "string" || typeof password !== "string") {
    return false;
  }
  const left = createHash("sha256").update(`${username}\0${password}`).digest();
  const right = createHash("sha256").update(`${expectedUsername}\0${expectedPassword}`).digest();
  return timingSafeEqual(left, right);
}
