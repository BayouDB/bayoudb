import { authenticateControlRequest } from "@/lib/auth/request";
import { requireAdministrator } from "@/lib/auth/authorization";
import { readBayouAuthConfig } from "@/lib/auth/better-auth";
import {
  createInvitationUsing,
  listInvitationsUsing,
  revokeInvitationUsing,
} from "@/lib/auth/onboarding";
import { getSystemDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredUuid } from "@/lib/validation/request";

export function GET(request: Request) {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request);
    requireAdministrator(principal);
    return listInvitationsUsing(getSystemDb(), principal.tenantId);
  });
}
export function POST(request: Request) {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    requireAdministrator(principal);
    const { token, ...invitation } = await createInvitationUsing(
      getSystemDb(),
      principal.tenantId,
      principal.subject,
      await parseJsonObject(request),
    );
    return {
      ...invitation,
      url: `${readBayouAuthConfig().publicUrl.origin}/join#${token}`,
    };
  });
}
export function DELETE(request: Request) {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    requireAdministrator(principal);
    const body = await parseJsonObject(request);
    return revokeInvitationUsing(
      getSystemDb(),
      principal.tenantId,
      requiredUuid(body.id, "id"),
    );
  });
}
