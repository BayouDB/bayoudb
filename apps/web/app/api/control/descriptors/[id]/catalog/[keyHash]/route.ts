import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { readDescriptorSample } from "@/lib/catalog/service";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string; keyHash: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    const response = await controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      requirePermission(principal, "descriptor_samples:read");
      const { id, keyHash } = await context.params;
      return readDescriptorSample(id, keyHash);
    });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  });
}
