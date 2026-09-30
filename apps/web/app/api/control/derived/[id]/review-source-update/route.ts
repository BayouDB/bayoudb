import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { getDerivedMetric } from "@/lib/db/derived";
import { reviewDerivedMetricSources } from "@/lib/derived/workflows";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

/**
 * Re-pin a `needs_review` definition's inputs onto their sources' current
 * versions and hand the result back *unpersisted*. A re-pinned input arrives
 * unconfirmed and unmapped on purpose: a new source version can change the
 * value type, the granularity, and the declared labels, so every answer the
 * operator gave about the old one has to be given again.
 */
export async function POST(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const { id } = await context.params;
      const view = await getDerivedMetric(id);
      requireNamespacePermission(principal, "definitions:write", view.namespaceId, "Derived metric");
      const body = await parseJsonObject(request);
      return reviewDerivedMetricSources(id, requiredRevision(body.revision));
    });
  });
}
