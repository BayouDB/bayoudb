import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import type { BrowserPrincipal } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { listDefinitionsUsing } from "@/lib/db/control-queries";
import { createDefinitionAggregateUsing, type DefinitionAuthorization } from "@/lib/db/definition-commands";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredUuid } from "@/lib/validation/request";
import { assertValidZenExpressions } from "@/lib/zen/adapter";

export async function GET(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      const parameters = new URL(request.url).searchParams;
      // Required, not defaulted: silently reading the default namespace would let a
      // caller that forgot to scope its request look like it worked.
      const namespaceId = requiredUuid(parameters.get("namespaceId"), "namespaceId");
      requireNamespacePermission(principal, "definitions:read", namespaceId, "Namespace");
      const includeHistory = parameters.get("history") === "true";
      return { definitions: await listDefinitionsUsing(getDb(), { namespaceId, includeHistory }) };
    });
  });
}

type Authorize = (request: Request, mutation: true) => Promise<unknown>;

export async function POSTUsing(request: Request, authorize: Authorize): Promise<Response> {
  return controlHandler(async () => {
    const principal = await authorize(request, true) as BrowserPrincipal | undefined;
    const body = await parseJsonObject(request);
    const draft = parseDefinitionDraft(body);
    if (principal) {
      requireNamespacePermission(principal, "definitions:write", draft.namespaceId, "Namespace");
    }
    const database = getDb();
    const authorizeMutation: DefinitionAuthorization | undefined = principal
      ? async (_tx, namespaceIds) => {
        for (const namespaceId of namespaceIds) {
          requireNamespacePermission(principal, "definitions:write", namespaceId, "Namespace");
        }
      }
      : undefined;
    return createDefinitionAggregateUsing(
      database,
      draft,
      assertValidZenExpressions,
      undefined,
      authorizeMutation,
    );
  });
}

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return POSTUsing(request, (input) => authenticateControlRequest(input, true));
  });
}
