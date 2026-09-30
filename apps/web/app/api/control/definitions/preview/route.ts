import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { previewBaseMetric } from "@/lib/definitions/preview";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      const body = await parseJsonObject(request);
      const draft = parseDefinitionDraft(body.draft);
      requireNamespacePermission(principal, "definitions:write", draft.namespaceId, "Namespace");
      return previewBaseMetric({
        draft: body.draft,
        eventJson: body.eventJson,
      });
    });
  });
}

