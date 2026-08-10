import { disconnectConnectedClientUsing } from "@/lib/auth/connected-clients";
import { requireSameOrigin } from "@/lib/auth/request";
import { requireSession } from "@/lib/auth/session";
import { controlHandler } from "@/lib/errors/http";
import { getDb } from "@/lib/db/client";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    const principal = await requireSession(request);
    requireSameOrigin(request);
    const { id } = await context.params;
    await disconnectConnectedClientUsing(getDb(), id, principal.subject);
    return { disconnected: true };
  });
}
