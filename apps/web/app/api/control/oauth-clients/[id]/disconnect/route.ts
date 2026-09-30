import { tenantRoute } from "@/lib/auth/tenant";
import { disconnectConnectedClientUsing } from "@/lib/auth/connected-clients";
import { requireSameOrigin } from "@/lib/auth/request";
import { requireSession } from "@/lib/auth/session";
import { controlHandler } from "@/lib/errors/http";
import { getSystemDb } from "@/lib/db/client";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await requireSession(request);
      requireSameOrigin(request);
      const { id } = await context.params;
      await disconnectConnectedClientUsing(getSystemDb(), id, principal.subject);
      return { disconnected: true };
    });
  });
}
