import { requireSameOrigin } from "@/lib/auth/request";
import { previewInvitationUsing } from "@/lib/auth/onboarding";
import { getSystemDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export function POST(request: Request) {
  return controlHandler(async () => {
    requireSameOrigin(request);
    const { token } = await parseJsonObject(request);
    return previewInvitationUsing(getSystemDb(), token);
  });
}
