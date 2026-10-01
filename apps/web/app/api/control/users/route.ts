import { tenantRoute } from "@/lib/auth/tenant";
import { requireAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import { listUsersUsing } from "@/lib/db/access-control";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";

export function GET(request: Request) {
  return tenantRoute(request, () => controlHandler(async () => {
    const principal = await authenticateControlRequest(request);
    requireAdministrator(principal);
    return listUsersUsing(getDb());
  }));
}
