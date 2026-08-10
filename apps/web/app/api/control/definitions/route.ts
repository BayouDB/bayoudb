import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission, requirePermission } from "@/lib/auth/authorization";
import type { BrowserPrincipal } from "@/lib/auth/session";
import { conflict } from "@/lib/errors/application-error";
import { getDb, type DatabaseTransaction } from "@/lib/db/client";
import { listDefinitionsUsing } from "@/lib/db/control-queries";
import { createDefinitionAggregateUsing, type DefinitionAuthorization, type DefinitionDraft } from "@/lib/db/definition-commands";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { controlHandler } from "@/lib/errors/http";
import { acceptSuggestionForAuthoringUsing } from "@/lib/recommendations/persistence";
import { optionalUuid, parseJsonObject, requiredUuid } from "@/lib/validation/request";
import { assertValidZenExpressions } from "@/lib/zen/adapter";

export async function GET(request: Request): Promise<Response> {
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
}

type Authorize = (request: Request, mutation: true) => Promise<unknown>;

export async function POSTUsing(request: Request, authorize: Authorize): Promise<Response> {
  return controlHandler(async () => {
    const principal = await authorize(request, true) as BrowserPrincipal | undefined;
    const body = await parseJsonObject(request);
    const suggestionId = optionalUuid(body.suggestionId, "suggestionId");
    const draft = parseDefinitionDraft(body);
    if (principal) {
      requireNamespacePermission(principal, "definitions:write", draft.namespaceId, "Namespace");
      if (suggestionId) requirePermission(principal, "suggestions:write");
    }
    const database = getDb();
    const authorizeMutation: DefinitionAuthorization | undefined = principal
      ? async (_tx, namespaceIds) => {
        for (const namespaceId of namespaceIds) {
          requireNamespacePermission(principal, "definitions:write", namespaceId, "Namespace");
        }
      }
      : undefined;
    const result = await createDefinitionAggregateUsing(database, draft, assertValidZenExpressions, suggestionId ? async (tx: DatabaseTransaction, saved: DefinitionDraft) => {
      if (saved.rowSource.kind !== "event" || saved.labels.some((label) => label.source !== "event")) {
        throw conflict("Scalar recommendations cannot accept array or item-scoped definitions");
      }
      await acceptSuggestionForAuthoringUsing(tx, suggestionId, {
        kind: "definition",
        name: saved.name,
        valuePath: saved.valueExpression,
        valueType: saved.valueType,
        labels: saved.labels.map(({ name, path }) => ({ name, path })),
        ...(saved.timestampSource?.kind === "field" ? {
          timestamp: {
            path: saved.timestampSource.path,
            encoding: saved.timestampSource.encoding,
          },
        } : {}),
      }, saved.descriptors);
    } : undefined, authorizeMutation);
    return { ...result, ...(suggestionId ? { suggestionTransition: "accepted" as const } : {}) };
  });
}

export async function POST(request: Request): Promise<Response> {
  return POSTUsing(request, (input) => authenticateControlRequest(input, true));
}
