import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { getDefinitionUsing } from "@/lib/db/control-queries";
import { editDefinitionAggregateUsing, softDeleteDefinitionUsing } from "@/lib/db/definition-commands";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { controlHandler } from "@/lib/errors/http";
import { notFound } from "@/lib/errors/application-error";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";
import { assertValidZenExpressions } from "@/lib/zen/adapter";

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
      const revision = requiredRevision(body.revision);
      const draft = parseDefinitionDraft(body);
      return editDefinitionAggregateUsing(
        database,
        id,
        revision,
        draft,
        assertValidZenExpressions,
        async (_tx, namespaceIds) => {
          for (const namespaceId of namespaceIds) {
            requireNamespacePermission(principal, "definitions:write", namespaceId, "Namespace");
          }
        },
      );
    });
  });
}
export async function DELETE(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const { id } = await context.params;
      const database = getDb();
      const owner = await getDefinitionUsing(database, id);
      if (!owner) throw notFound("Metric definition");
      requireNamespacePermission(principal, "definitions:write", owner.namespaceId, "Metric definition");
      const revision = requiredRevision(Number(new URL(request.url).searchParams.get("revision")));
      return softDeleteDefinitionUsing(database, id, revision, async (_tx, namespaceIds) => {
        for (const namespaceId of namespaceIds) {
          requireNamespacePermission(principal, "definitions:write", namespaceId, "Metric definition");
        }
      });
    });
  });
}
