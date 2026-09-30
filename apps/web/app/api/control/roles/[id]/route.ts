import { tenantRoute } from "@/lib/auth/tenant";
import { requireAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import {
  deleteRoleUsing,
  updateRoleUsing,
  type RoleWriteInput,
} from "@/lib/db/access-control";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision, requiredUuid } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requireAdministrator(principal);
      const body = await parseJsonObject(request);
      const { id } = await context.params;
      return updateRoleUsing(
        getDb(),
        requiredUuid(id, "id"),
        requiredRevision(body.revision),
        body as RoleWriteInput,
      );
    });
  });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requireAdministrator(principal);
      const { id } = await context.params;
      const revision = Number(new URL(request.url).searchParams.get("revision"));
      return deleteRoleUsing(getDb(), requiredUuid(id, "id"), requiredRevision(revision));
    });
  });
}
