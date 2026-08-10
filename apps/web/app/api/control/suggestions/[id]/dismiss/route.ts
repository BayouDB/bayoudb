import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { transitionSuggestionUsing } from "@/lib/recommendations/persistence";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    requirePermission(principal, "suggestions:write");
    const { id } = await context.params;
    return transitionSuggestionUsing(getDb(), id, "dismissed");
  });
}
