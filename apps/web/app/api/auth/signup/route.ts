import { requireSameOrigin } from "@/lib/auth/request";
import { signupUsing } from "@/lib/auth/onboarding";
import { getSystemDb } from "@/lib/db/client";
import { errorResponse } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const result = await signupUsing(
      getSystemDb(),
      await parseJsonObject(request),
    );
    return Response.json(
      { url: result.url },
      {
        status: 201,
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
