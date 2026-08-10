import { NextResponse } from "next/server";

import { requireSameOrigin } from "@/lib/auth/request";
import { getAuth } from "@/lib/auth/runtime";
import { requireAuthenticatedSession } from "@/lib/auth/session";
import { errorResponse } from "@/lib/errors/http";

export async function POST(request: Request): Promise<Response> {
  try {
    await requireAuthenticatedSession(request);
    requireSameOrigin(request);
    const result = await getAuth().api.signOut({
      headers: request.headers,
      returnHeaders: true,
    });
    const response = NextResponse.json(
      { loggedOut: result.response.success },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    for (const cookie of result.headers.getSetCookie()) response.headers.append("Set-Cookie", cookie);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
