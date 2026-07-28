import { NextResponse } from "next/server";

import { requireSameOrigin } from "@/lib/auth/request";
import { requireSession, SESSION_COOKIE } from "@/lib/auth/session";
import { errorResponse } from "@/lib/errors/http";

export async function POST(request: Request): Promise<Response> {
  try {
    await requireSession(request);
    requireSameOrigin(request);
    const response = NextResponse.json(
      { loggedOut: true },
      { headers: { "Cache-Control": "no-store" } },
    );
    response.cookies.set(SESSION_COOKIE, "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
