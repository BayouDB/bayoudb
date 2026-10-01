import { authenticateControlRequest } from "@/lib/auth/request";
import { requireDeploymentAdministrator } from "@/lib/auth/authorization";
import { listPlatformUsersUsing } from "@/lib/db/access-control";
import { getSystemDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";

export function GET(request: Request) {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request);
    requireDeploymentAdministrator(principal);
    return listPlatformUsersUsing(getSystemDb());
  });
}
