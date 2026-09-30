import { tenantRoute } from "@/lib/auth/tenant";
import { requireAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import { updateUserRolesUsing } from "@/lib/db/access-control";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision, requiredString } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requireAdministrator(principal);
      const body = await parseJsonObject(request);
      const { id } = await context.params;
      return updateUserRolesUsing(
        getDb(),
        requiredString(id, "id"),
        requiredRevision(body.revision),
        body.roleIds,
        principal.subject,
      );
    });
  });
}
