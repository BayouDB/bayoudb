import { tenantRoute } from "@/lib/auth/tenant";
import { requireDeploymentAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import { revokeUserSessionsForAdministratorUsing } from "@/lib/db/access-control";
import { getSystemDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { requiredString } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requireDeploymentAdministrator(principal);
      const { id } = await context.params;
      return revokeUserSessionsForAdministratorUsing(getSystemDb(), requiredString(id, "id"));
    });
  });
}
