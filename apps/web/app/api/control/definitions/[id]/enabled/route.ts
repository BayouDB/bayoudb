import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { getDefinitionUsing } from "@/lib/db/control-queries";
import { setDefinitionEnabledUsing } from "@/lib/db/definition-lifecycle";
import { notFound, validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const { id } = await context.params;
      const database = getDb();
      const owner = await getDefinitionUsing(database, id);
      if (!owner) throw notFound("Metric definition");
      requireNamespacePermission(principal, "definitions:write", owner.namespaceId, "Metric definition");
      const body = await parseJsonObject(request);
      if (typeof body.enabled !== "boolean") throw validationError({ enabled: ["must be a boolean"] });
      return setDefinitionEnabledUsing(database, id, body.enabled, requiredRevision(body.revision), async (_tx, namespaceIds) => {
        for (const namespaceId of namespaceIds) {
          requireNamespacePermission(principal, "definitions:write", namespaceId, "Metric definition");
        }
      });
    });
  });
}
