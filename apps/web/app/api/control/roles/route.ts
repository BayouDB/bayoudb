import { tenantRoute } from "@/lib/auth/tenant";
import { requireAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import {
  createRoleUsing,
  listRolesUsing,
  type RoleWriteInput,
} from "@/lib/db/access-control";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      requireAdministrator(principal);
      return listRolesUsing(getDb());
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requireAdministrator(principal);
      const body = await parseJsonObject(request);
      return createRoleUsing(getDb(), body as RoleWriteInput);
    });
  });
}
