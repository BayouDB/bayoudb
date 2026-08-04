import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { createNamespaceUsing, listNamespacesUsing } from "@/lib/db/namespaces";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredNamespaceName } from "@/lib/validation/request";

// Namespaces are read and written with the same capabilities as the definitions
// they scope. A namespace-level grant is a later concern; adding a capability now
// would ship an authorization surface nothing enforces.
export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:read");
    return { namespaces: await listNamespacesUsing(getDb()) };
  });
}

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    return createNamespaceUsing(getDb(), requiredNamespaceName(body.name));
  });
}
