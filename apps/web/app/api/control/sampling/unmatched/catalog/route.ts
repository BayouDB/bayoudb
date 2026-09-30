import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { parseCatalogFilters } from "@/lib/clickhouse/catalog";
import { listUnmatchedSamples } from "@/lib/catalog/service";
import { controlHandler } from "@/lib/errors/http";

export async function GET(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    const response = await controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      requirePermission(principal, "unmatched_samples:read");
      const url = new URL(request.url);
      const rawLimit = url.searchParams.get("limit");
      return listUnmatchedSamples({
        limit: rawLimit === null ? undefined : Number(rawLimit),
        filters: parseCatalogFilters(url.searchParams.getAll("filter")),
      });
    });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  });
}
