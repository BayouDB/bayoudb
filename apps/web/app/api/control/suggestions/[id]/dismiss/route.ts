import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { transitionSuggestionUsing } from "@/lib/recommendations/persistence";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "suggestions:write", true);
    const { id } = await context.params;
    return transitionSuggestionUsing(getDb(), id, "dismissed");
  });
}
