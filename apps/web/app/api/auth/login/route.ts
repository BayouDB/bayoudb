import { APIError } from "better-auth/api";
import { ApplicationError } from "@/lib/errors/application-error";
import { NextResponse } from "next/server";

import {
  DEPLOYMENT_ADMIN_EMAIL,
  createBayouAuth,
  readBayouAuthConfig,
  validateSignedOAuthQuery,
} from "@/lib/auth/better-auth";
import { checkLoginAttemptUsing, recordLoginAttemptUsing, withCredentialAdvisoryLockUsing } from "@/lib/auth/login-throttle";
import { authorizationSucceeded } from "@/lib/auth/oauth-query";
import { requireSameOrigin } from "@/lib/auth/request";
import { loadBrowserPrincipalUsing, type BrowserAuthSession } from "@/lib/db/access-control";
import { getSystemDb } from "@/lib/db/client";
import { errorResponse } from "@/lib/errors/http";

const LOCAL_SIGN_IN_ERRORS = new Set(["INVALID_EMAIL_OR_PASSWORD", "INVALID_EMAIL", "FAILED_TO_CREATE_SESSION"]);
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+$/;

type LoginOutcome =
  | { kind: "limited"; retryAfterSeconds: number }
  | { kind: "invalid" }
  | {
      kind: "success";
      cookies: string[];
      principal: { subject: string; name: string; expiresAt: Date };
      url: string;
    };

type BetterAuthSignInResult = {
  headers: Headers;
  response: { url?: string };
};

function invalidCredentials(): Response {
  return NextResponse.json(
    { error: { code: "invalid_credentials", message: "Invalid credentials" } },
    { status: 401, headers: { "Cache-Control": "private, no-store" } },
  );
}

function limitedCredentials(seconds: number): Response {
  return NextResponse.json(
    { error: { code: "login_rate_limited", message: "Too many login attempts" } },
    {
      status: 429,
      headers: {
        "Cache-Control": "private, no-store",
        "Retry-After": String(seconds),
      },
    },
  );
}

function cookieHeaders(headers: Headers): Headers {
  const setCookies = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (headers.get("set-cookie") ? [headers.get("set-cookie") as string] : []);
  return new Headers({ cookie: setCookies.map((cookie) => cookie.split(";", 1)[0]).join("; ") });
}

function continuationUrl(path: string, oauthQuery: string | undefined): string {
  return oauthQuery ? `${path}?oauth_query=${encodeURIComponent(oauthQuery)}` : path;
}

export async function POST(request: Request): Promise<Response> {
  try {
    requireSameOrigin(request);
    const config = readBayouAuthConfig();
    const body: unknown = await request.json().catch(() => null);
    const fields = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const identifier = typeof fields.identifier === "string" ? fields.identifier : "";
    const password = typeof fields.password === "string" ? fields.password : "";
    const oauthQuery = await validateSignedOAuthQuery(fields.oauth_query, config.secret);
    if (fields.oauth_query !== undefined && !oauthQuery) {
      return NextResponse.json(
        { error: { code: "auth_request_invalid", message: "Authentication request is invalid" } },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const trimmedIdentifier = identifier.trim();
    const email = identifier === config.adminUsername
      ? DEPLOYMENT_ADMIN_EMAIL
      : trimmedIdentifier.toLowerCase();
    const emailLooksValid = EMAIL_SHAPE.test(email);
    const database = getSystemDb();
    const outcome = await withCredentialAdvisoryLockUsing(database, email, async (transaction): Promise<LoginOutcome> => {
      const auth = createBayouAuth({ database: transaction });
      const gate = await checkLoginAttemptUsing(transaction, email);
      if (gate.outcome === "limited") {
        return { kind: "limited", retryAfterSeconds: gate.retryAfterSeconds };
      }
      const recordFailure = async (): Promise<LoginOutcome> => {
        const recorded = await recordLoginAttemptUsing(transaction, email, false);
        return recorded.outcome === "limited"
          ? { kind: "limited", retryAfterSeconds: recorded.retryAfterSeconds }
          : { kind: "invalid" };
      };
      if (!emailLooksValid || !password) {
        return recordFailure();
      }

      let result: BetterAuthSignInResult;
      try {
        result = await auth.api.signInEmail({
          ...(oauthQuery ? { request, asResponse: false as const } : {}),
          headers: request.headers,
          returnHeaders: true,
          body: {
            email,
            password,
            ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
          },
        });
      } catch (error) {
        if (!oauthQuery || (error instanceof APIError && LOCAL_SIGN_IN_ERRORS.has(error.body?.code ?? ""))) {
          return recordFailure();
        }
        // The provider can fail after verifying credentials and issuing a
        // session. Throw to roll back that session and leave throttling intact.
        throw new ApplicationError("upstream", "Could not complete OAuth authorization");
      }

      if (oauthQuery && !await authorizationSucceeded(result.response.url, config.publicUrl, oauthQuery, config.secret)) {
        throw new ApplicationError("upstream", "Could not complete OAuth authorization");
      }
      const sessionHeaders = cookieHeaders(result.headers);
      const authSession = await auth.api.getSession({ headers: sessionHeaders }) as BrowserAuthSession | null;
      const principal = await loadBrowserPrincipalUsing(transaction, authSession);
      if (!principal) {
        const failure = await recordFailure();
        try {
          await auth.api.signOut({ headers: sessionHeaders });
        } catch {
          // Generation validation already makes this session unusable.
        }
        return failure;
      }
      await recordLoginAttemptUsing(transaction, email, true);
      const setCookies = typeof result.headers.getSetCookie === "function"
        ? result.headers.getSetCookie()
        : (result.headers.get("set-cookie") ? [result.headers.get("set-cookie") as string] : []);
      return {
        kind: "success",
        cookies: setCookies,
        principal: {
          subject: principal.subject,
          name: principal.name,
          expiresAt: principal.authentication.expiresAt,
        },
        url: principal.passwordChangeRequired
          ? continuationUrl("/password/change", oauthQuery)
          : (result.response.url ?? "/"),
      };
    });

    if (outcome.kind === "limited") return limitedCredentials(outcome.retryAfterSeconds);
    if (outcome.kind === "invalid") return invalidCredentials();
    const response = NextResponse.json(
      {
        principal: {
          subject: outcome.principal.subject,
          name: outcome.principal.name,
          expiresAt: outcome.principal.expiresAt.toISOString(),
        },
        url: outcome.url,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    for (const cookie of outcome.cookies) response.headers.append("Set-Cookie", cookie);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
