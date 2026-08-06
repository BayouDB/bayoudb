import { APIError } from "better-auth";
import { NextResponse } from "next/server";

import { DEPLOYMENT_ADMIN_EMAIL, DEPLOYMENT_ADMIN_USER_ID, readBayouAuthConfig } from "@/lib/auth/better-auth";
import { applyLoginAttempt } from "@/lib/auth/login-throttle";
import { requireSameOrigin } from "@/lib/auth/request";
import { getAuth } from "@/lib/auth/runtime";
import { verifyAdminCredential } from "@/lib/auth/session";
import { errorResponse } from "@/lib/errors/http";

export async function POST(request: Request): Promise<Response> {
  try {
    requireSameOrigin(request);
    const body: unknown = await request.json().catch(() => null);
    const fields = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const username = fields.username;
    const password = fields.password;
    const oauthQuery = typeof fields.oauth_query === "string" ? fields.oauth_query : undefined;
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
    const config = readBayouAuthConfig();
    const auth = getAuth();
    const result = await auth.api.signInEmail({
      headers: request.headers,
      returnHeaders: true,
      body: {
        email: DEPLOYMENT_ADMIN_EMAIL,
        password: password as string,
        ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
      },
    });
    const signIn = result.response;
    const response = NextResponse.json(
      {
        principal: {
          subject: DEPLOYMENT_ADMIN_USER_ID,
          expiresAt: new Date(Date.now() + config.sessionSeconds * 1000).toISOString(),
        },
        redirect: signIn.redirect,
        url: signIn.url,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    for (const cookie of result.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
    return response;
  } catch (error) {
    if (error instanceof APIError) {
      return NextResponse.json(
        { error: { code: "auth_request_invalid", message: "Authentication request is invalid" } },
        { status: error.statusCode, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    return errorResponse(error);
  }
}
