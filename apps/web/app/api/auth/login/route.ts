import { NextResponse } from "next/server";

import { applyLoginAttempt } from "@/lib/auth/login-throttle";
import { requireSameOrigin } from "@/lib/auth/request";
import {
  createSessionToken,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  sessionCookieOptions,
  verifyAdminCredential,
} from "@/lib/auth/session";
import { errorResponse } from "@/lib/errors/http";

export async function POST(request: Request): Promise<Response> {
  try {
    requireSameOrigin(request);
    const body: unknown = await request.json().catch(() => null);
    const username = body && typeof body === "object" ? (body as Record<string, unknown>).username : undefined;
    const password = body && typeof body === "object" ? (body as Record<string, unknown>).password : undefined;
    const attempt = await applyLoginAttempt(verifyAdminCredential(username, password));
    if (attempt.outcome === "limited") {
      return NextResponse.json(
        { error: { code: "login_rate_limited", message: "Too many login attempts" } },
        {
          status: 429,
          headers: {
            "Cache-Control": "private, no-store",
            "Retry-After": String(attempt.retryAfterSeconds),
          },
        },
      );
    }
    if (attempt.outcome === "invalid") {
      return NextResponse.json(
        { error: { code: "invalid_credentials", message: "Invalid credentials" } },
        { status: 401, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const expires = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
    const response = NextResponse.json(
      { principal: { subject: "deployment-admin", expiresAt: expires.toISOString() } },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    response.cookies.set(SESSION_COOKIE, await createSessionToken(), sessionCookieOptions(expires));
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
