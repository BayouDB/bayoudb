import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { editDefinitionAggregateUsing, softDeleteDefinitionUsing } from "@/lib/db/definition-commands";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";
import { assertValidZenExpressions } from "@/lib/zen/adapter";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    const revision = requiredRevision(body.revision);
    const { id } = await context.params;
    return editDefinitionAggregateUsing(getDb(), id, revision, parseDefinitionDraft(body), assertValidZenExpressions);
  });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const revision = requiredRevision(Number(new URL(request.url).searchParams.get("revision")));
    const { id } = await context.params;
    return softDeleteDefinitionUsing(getDb(), id, revision);
  });
}
