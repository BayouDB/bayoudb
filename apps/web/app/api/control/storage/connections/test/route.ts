import { tenantRoute } from "@/lib/auth/tenant";
import { requireDeploymentAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";
import { testStorageConnection } from "@/lib/storage/store";
export function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      requireDeploymentAdministrator(await authenticateControlRequest(request, true));
      return testStorageConnection(await parseJsonObject(request));
    });
  });
}
