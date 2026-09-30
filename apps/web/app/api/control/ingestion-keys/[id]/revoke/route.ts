import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { revokeIngestionApiKeyUsing } from "@/lib/db/ingestion-api-keys";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requirePermission(principal, "ingestion_keys:write");
      const { id } = await context.params;
      return revokeIngestionApiKeyUsing(getDb(), id);
    });
  });
}
