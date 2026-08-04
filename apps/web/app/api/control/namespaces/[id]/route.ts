import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { renameNamespaceUsing, softDeleteNamespaceUsing } from "@/lib/db/namespaces";
import { controlHandler } from "@/lib/errors/http";
import {
  parseJsonObject,
  requiredNamespaceName,
  requiredRevision,
  requiredUuid,
} from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    const { id } = await context.params;
    return renameNamespaceUsing(
      getDb(),
      requiredUuid(id, "id"),
      requiredRevision(body.revision),
      requiredNamespaceName(body.name),
    );
  });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const { id } = await context.params;
    return softDeleteNamespaceUsing(
      getDb(),
      requiredUuid(id, "id"),
      requiredRevision(Number(new URL(request.url).searchParams.get("revision"))),
    );
  });
}
