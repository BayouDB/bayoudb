import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { listDefinitionsUsing } from "@/lib/db/control-queries";
import { createDefinitionAggregateUsing } from "@/lib/db/definition-commands";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { controlHandler } from "@/lib/errors/http";
import { acceptSuggestionForAuthoringUsing } from "@/lib/recommendations/persistence";
import { optionalUuid, parseJsonObject, requiredUuid } from "@/lib/validation/request";
import { assertValidZenExpressions } from "@/lib/zen/adapter";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:read");
    const parameters = new URL(request.url).searchParams;
    // Required, not defaulted: silently reading the default namespace would let a
    // caller that forgot to scope its request look like it worked.
    const namespaceId = requiredUuid(parameters.get("namespaceId"), "namespaceId");
    const includeHistory = parameters.get("history") === "true";
    return { definitions: await listDefinitionsUsing(getDb(), { namespaceId, includeHistory }) };
  });
}

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    const suggestionId = optionalUuid(body.suggestionId, "suggestionId");
    if (suggestionId) await authorizeControlRequest(request, "suggestions:write", true);
    const draft = parseDefinitionDraft(body);
    const database = getDb();
    const result = await createDefinitionAggregateUsing(database, draft, assertValidZenExpressions, suggestionId ? async (tx, saved) => {
      await acceptSuggestionForAuthoringUsing(tx, suggestionId, {
        kind: "definition",
        name: saved.name,
        valuePath: saved.valueExpression,
        valueType: saved.valueType,
        labels: saved.labels,
        // Only an explicit *field* override describes a timestamp the
        // suggestion can be said to have proposed. An inherited policy belongs
        // to the descriptor, and arrival time is the absence of a proposal.
        ...(saved.timestampSource?.kind === "field" ? { timestamp: {
          path: saved.timestampSource.path,
          encoding: saved.timestampSource.encoding,
        } } : {}),
      }, saved.descriptors);
    } : undefined);
    return { ...result, ...(suggestionId ? { suggestionTransition: "accepted" as const } : {}) };
  });
}
