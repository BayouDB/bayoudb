import { tenantRoute } from "@/lib/auth/tenant";
import { requireAdministrator, requireDeploymentAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import {
  createUserUsing,
  listUsersUsing,
  type UserCreateInput,
} from "@/lib/db/access-control";
import { sql } from "drizzle-orm";
import { getDb, getSystemDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      requireAdministrator(principal);
      return listUsersUsing(getDb());
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requireAdministrator(principal);
      const body = await parseJsonObject(request);
      requireDeploymentAdministrator(principal);
      return getSystemDb().transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('bayou.tenant_id', ${principal.tenantId}, true)`);
        return createUserUsing(tx as unknown as ReturnType<typeof getSystemDb>, body as UserCreateInput);
      });
    });
  });
}
