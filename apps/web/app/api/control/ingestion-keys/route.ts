import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { listIngestionApiKeysUsing } from "@/lib/db/control-queries";
import { addIngestionApiKeyUsing } from "@/lib/db/ingestion-api-keys";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredString } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      requirePermission(principal, "ingestion_keys:read");
      return { ingestionKeys: await listIngestionApiKeysUsing(getDb()) };
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requirePermission(principal, "ingestion_keys:write");
      const body = await parseJsonObject(request);
      return addIngestionApiKeyUsing(getDb(), requiredString(body.name, "name"));
    });
  });
}
