import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { setDescriptorSamplingUsing } from "@/lib/db/sampling";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "sampling:write", true);
    const body = await parseJsonObject(request);
    const { id } = await context.params;
    return setDescriptorSamplingUsing(getDb(), id, {
      enabled: body.enabled as boolean,
      ttlHours: body.ttlHours as number,
    }, requiredRevision(body.revision));
  });
}
