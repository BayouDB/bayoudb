import { authorizeControlRequest } from "@/lib/auth/request";
import { readUnmatchedSample } from "@/lib/catalog/service";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ keyHash: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "unmatched_samples:read");
    const { keyHash } = await context.params;
    return readUnmatchedSample(keyHash);
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
