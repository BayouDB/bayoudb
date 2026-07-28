import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { listDefinitionsUsing } from "@/lib/db/control-queries";
import { createDefinitionAggregateUsing } from "@/lib/db/definition-commands";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";
import { assertValidZenExpressions } from "@/lib/zen/adapter";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:read");
    const includeHistory = new URL(request.url).searchParams.get("history") === "true";
    return { definitions: await listDefinitionsUsing(getDb(), includeHistory) };
  });
}

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const draft = parseDefinitionDraft(await parseJsonObject(request));
    return createDefinitionAggregateUsing(getDb(), draft, assertValidZenExpressions);
  });
}
