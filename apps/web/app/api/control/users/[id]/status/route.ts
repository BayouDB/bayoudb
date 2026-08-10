import { requireAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import { updateUserStatusUsing } from "@/lib/db/access-control";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision, requiredString } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    requireAdministrator(principal);
    const body = await parseJsonObject(request);
    const { id } = await context.params;
    return updateUserStatusUsing(
      getDb(),
      requiredString(id, "id"),
      requiredRevision(body.revision),
      body.disabled,
      principal.subject,
    );
  });
}
