import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { previewDerivedMetric } from "@/lib/derived/workflows";
import { parseDerivedMetricDraft } from "@/lib/derived/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

/**
 * Preview runs the *production* builder against an unpersisted draft, once.
 * Nothing is written, no separate input series is fetched, and no arithmetic
 * happens here — the projection already carries each raw input value, and for
 * the calculation stage the missing-input flag beside the final value.
 */
export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const body = await parseJsonObject(request);
      const draft = parseDerivedMetricDraft(body.draft);
      requireNamespacePermission(principal, "definitions:write", draft.namespaceId, "Namespace");
      return previewDerivedMetric({
        stage: body.stage,
        draft,
        query: body.query,
      });
    });
  });
}
