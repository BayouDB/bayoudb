import { requireSameOrigin } from "@/lib/auth/request";
import { acceptInvitationUsing } from "@/lib/auth/onboarding";
import { getSystemDb } from "@/lib/db/client";
import { errorResponse } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const result = await acceptInvitationUsing(
      getSystemDb(),
      await parseJsonObject(request),
    );
    if (result.kind !== "success")
      return Response.json(
        {
          error: {
            message:
              result.kind === "limited"
                ? "Too many attempts. Try again shortly."
                : "Invalid credentials",
          },
        },
        {
          status: result.kind === "limited" ? 429 : 401,
          headers: {
            "Cache-Control": "private, no-store",
            ...(result.kind === "limited"
              ? { "Retry-After": String(result.retryAfterSeconds) }
              : {}),
          },
        },
      );
    return Response.json(
      { url: result.url },
      {
        headers: {
          "Set-Cookie": result.cookie,
          "Cache-Control": "private, no-store",
        },
      },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
