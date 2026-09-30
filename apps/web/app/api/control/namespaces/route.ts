import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { authorizedNamespaceIds, hasPermission, requirePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { createNamespaceUsing, listNamespacesUsing } from "@/lib/db/namespaces";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredNamespaceName } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      const scope = hasPermission(principal, "namespaces:manage")
        ? "all"
        : (requirePermission(principal, "definitions:read"), authorizedNamespaceIds(principal, "definitions:read"));
      return { namespaces: await listNamespacesUsing(getDb(), scope) };
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requirePermission(principal, "namespaces:manage");
      const body = await parseJsonObject(request);
      return createNamespaceUsing(getDb(), requiredNamespaceName(body.name));
    });
  });
}
