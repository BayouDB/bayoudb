import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { listSuggestionsUsing } from "@/lib/recommendations/persistence";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "suggestions:read");
    const scope = new URL(request.url).searchParams.get("scope") ?? undefined;
    return { suggestions: await listSuggestionsUsing(getDb(), scope) };
  });
}
