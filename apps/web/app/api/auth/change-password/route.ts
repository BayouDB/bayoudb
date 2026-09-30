import { NextResponse } from "next/server";

import { readBayouAuthConfig, validateSignedOAuthQuery } from "@/lib/auth/better-auth";
import { requireSameOrigin } from "@/lib/auth/request";
import { getAuth } from "@/lib/auth/runtime";
import { requireAuthenticatedSession } from "@/lib/auth/session";
import {
  changeOwnPasswordUsing,
  completeRequiredPasswordChangeUsing,
} from "@/lib/db/access-control";
import { validationError } from "@/lib/errors/application-error";
import { getSystemDb } from "@/lib/db/client";
import { errorResponse } from "@/lib/errors/http";

function loginContinuation(oauthQuery: string | undefined): string {
  return oauthQuery ? `/login?oauth_query=${encodeURIComponent(oauthQuery)}` : "/login";
}

export async function POST(request: Request): Promise<Response> {
  try {
    const principal = await requireAuthenticatedSession(request);
    requireSameOrigin(request);
    const config = readBayouAuthConfig();
    const body: unknown = await request.json().catch(() => null);
    const fields = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const oauthQuery = await validateSignedOAuthQuery(fields.oauth_query, config.secret);
    if (fields.oauth_query !== undefined && !oauthQuery) {
      return NextResponse.json(
        { error: { code: "auth_request_invalid", message: "Authentication request is invalid" } },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const newPassword = fields.newPassword;
    const confirmPassword = fields.confirmPassword;
    const currentPassword = typeof fields.currentPassword === "string" ? fields.currentPassword : null;
    if (
      typeof newPassword !== "string" ||
      typeof confirmPassword !== "string" ||
      (!principal.passwordChangeRequired && currentPassword === null)
    ) {
      return NextResponse.json(
        { error: { code: "validation", message: "Request validation failed" } },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (newPassword !== confirmPassword) {
      throw validationError({ confirmPassword: ["must match newPassword"] });
    }

    if (principal.passwordChangeRequired) {
      await completeRequiredPasswordChangeUsing(getSystemDb(), {
        userId: principal.subject,
        newPassword,
      });
    } else {
      if (currentPassword === null) throw validationError({ currentPassword: ["is required"] });
      await changeOwnPasswordUsing(getSystemDb(), {
        userId: principal.subject,
        currentPassword,
        newPassword,
      });
    }

    const signOut = await getAuth().api.signOut({
      headers: request.headers,
      returnHeaders: true,
    });
    const response = NextResponse.json(
      { url: loginContinuation(oauthQuery) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    for (const cookie of signOut.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
