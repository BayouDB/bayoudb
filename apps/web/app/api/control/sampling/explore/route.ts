import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireDiscoveryPermission } from "@/lib/catalog/discovery";
import { exploreCatalog } from "@/lib/catalog/explorer";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";

/** Read-only POST keeps search values out of URLs and access logs. */
export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    const response = await controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requireDiscoveryPermission(principal);
      const reader = request.body?.getReader();
      if (!reader) throw validationError({ discovery: ["Provide a discovery request."] });
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 32 * 1024) {
          await reader.cancel();
          throw validationError({ discovery: ["Discovery requests must fit within 32 KiB."] });
        }
        chunks.push(value);
      }
      let input: unknown;
      try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw validationError({ discovery: ["Provide valid JSON."] }); }
      return exploreCatalog(principal, input);
    });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  });
}
