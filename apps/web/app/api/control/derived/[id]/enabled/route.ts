import { authorizeControlRequest } from "@/lib/auth/request";
import { setDerivedMetricEnabled } from "@/lib/db/derived";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    if (typeof body.enabled !== "boolean") throw validationError({ enabled: ["must be a boolean"] });
    const { id } = await context.params;
    return setDerivedMetricEnabled(id, body.enabled, requiredRevision(body.revision));
  });
}
