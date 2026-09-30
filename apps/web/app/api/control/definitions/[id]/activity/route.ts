import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { getDefinitionByMetricIdUsing } from "@/lib/db/control-queries";
import { queryDefinitionActivity } from "@/lib/clickhouse/activity";
import { notFound } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    const response = await controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      const { id } = await context.params;
      const definition = await getDefinitionByMetricIdUsing(getDb(), id);
      if (!definition) throw notFound("Metric definition");
      requireNamespacePermission(principal, "definitions:read", definition.namespaceId, "Metric definition");
      return queryDefinitionActivity(id);
    });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  });
}
