import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { getDerivedMetric, softDeleteDerivedMetric, updateDerivedMetric } from "@/lib/db/derived";
import { parseDerivedMetricDraft } from "@/lib/derived/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      const includeHistory = new URL(request.url).searchParams.get("history") === "true";
      const { id } = await context.params;
      const view = await getDerivedMetric(id, includeHistory);
      requireNamespacePermission(principal, "definitions:read", view.namespaceId, "Derived metric");
      return view;
    });
  });
}

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const { id } = await context.params;
      const owner = await getDerivedMetric(id);
      requireNamespacePermission(principal, "definitions:write", owner.namespaceId, "Derived metric");
      const body = await parseJsonObject(request);
      const revision = requiredRevision(body.revision);
      return updateDerivedMetric(id, revision, parseDerivedMetricDraft(body), async (_tx, namespaceIds) => {
        for (const namespaceId of namespaceIds) {
          requireNamespacePermission(principal, "definitions:write", namespaceId, "Derived metric");
        }
      });
    });
  });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const { id } = await context.params;
      const owner = await getDerivedMetric(id);
      requireNamespacePermission(principal, "definitions:write", owner.namespaceId, "Derived metric");
      const revision = requiredRevision(Number(new URL(request.url).searchParams.get("revision")));
      return softDeleteDerivedMetric(id, revision, async (_tx, namespaceIds) => {
        for (const namespaceId of namespaceIds) {
          requireNamespacePermission(principal, "definitions:write", namespaceId, "Derived metric");
        }
      });
    });
  });
}
