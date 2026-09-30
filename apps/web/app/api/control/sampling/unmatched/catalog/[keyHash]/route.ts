import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { readUnmatchedSample } from "@/lib/catalog/service";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ keyHash: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    const response = await controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      requirePermission(principal, "unmatched_samples:read");
      const { keyHash } = await context.params;
      return readUnmatchedSample(keyHash);
    });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  });
}
