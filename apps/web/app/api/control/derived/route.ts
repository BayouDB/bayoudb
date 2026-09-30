import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { createDerivedMetric, listDerivedMetrics } from "@/lib/db/derived";
import { parseDerivedMetricDraft } from "@/lib/derived/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredUuid } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      const parameters = new URL(request.url).searchParams;
      const namespaceId = requiredUuid(parameters.get("namespaceId"), "namespaceId");
      requireNamespacePermission(principal, "definitions:read", namespaceId, "Namespace");
      const includeHistory = parameters.get("history") === "true";
      return { definitions: await listDerivedMetrics({ namespaceId, includeHistory }) };
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const body = await parseJsonObject(request);
      const draft = parseDerivedMetricDraft(body);
      return createDerivedMetric(draft, async (_tx, namespaceIds) => {
        for (const namespaceId of namespaceIds) {
          requireNamespacePermission(principal, "definitions:write", namespaceId, "Namespace");
        }
      });
    });
  });
}
