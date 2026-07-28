import { authorizeControlRequest } from "@/lib/auth/request";
import { queryDefinitionActivity } from "@/lib/clickhouse/activity";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:read");
    const { id } = await context.params;
    return queryDefinitionActivity(id);
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
