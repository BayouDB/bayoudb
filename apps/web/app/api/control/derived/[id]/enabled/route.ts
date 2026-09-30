import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { getDerivedMetric, setDerivedMetricEnabled } from "@/lib/db/derived";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const { id } = await context.params;
      const owner = await getDerivedMetric(id);
      requireNamespacePermission(principal, "definitions:write", owner.namespaceId, "Derived metric");
      const body = await parseJsonObject(request);
      if (typeof body.enabled !== "boolean") throw validationError({ enabled: ["must be a boolean"] });
      return setDerivedMetricEnabled(id, body.enabled, requiredRevision(body.revision), async (_tx, namespaceIds) => {
        for (const namespaceId of namespaceIds) {
          requireNamespacePermission(principal, "definitions:write", namespaceId, "Derived metric");
        }
      });
    });
  });
}
