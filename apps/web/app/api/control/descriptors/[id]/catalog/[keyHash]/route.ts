import { authorizeControlRequest } from "@/lib/auth/request";
import { readDescriptorSample } from "@/lib/catalog/service";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string; keyHash: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "descriptor_samples:read");
    const { id, keyHash } = await context.params;
    return readDescriptorSample(id, keyHash);
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
