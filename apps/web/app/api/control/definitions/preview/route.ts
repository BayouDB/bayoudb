import { authorizeControlRequest } from "@/lib/auth/request";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";
import { previewDefinition } from "@/lib/zen/preview";

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    if (typeof body.eventJson !== "string") throw validationError({ eventJson: ["must be JSON text"] });
    return previewDefinition(parseDefinitionDraft(body.draft), body.eventJson);
  });
}
