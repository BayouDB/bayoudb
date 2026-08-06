import { disconnectConnectedClient } from "@/lib/auth/connected-clients";
import { requireSameOrigin } from "@/lib/auth/request";
import { requireSession } from "@/lib/auth/session";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await requireSession(request);
    requireSameOrigin(request);
    const { id } = await context.params;
    await disconnectConnectedClient(id);
    return { disconnected: true };
  });
}
