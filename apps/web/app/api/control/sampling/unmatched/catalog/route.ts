import { authorizeControlRequest } from "@/lib/auth/request";
import { parseCatalogFilters } from "@/lib/clickhouse/catalog";
import { listUnmatchedSamples } from "@/lib/catalog/service";
import { controlHandler } from "@/lib/errors/http";

export async function GET(request: Request): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "unmatched_samples:read");
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get("limit");
    return listUnmatchedSamples({
      limit: rawLimit === null ? undefined : Number(rawLimit),
      filters: parseCatalogFilters(url.searchParams.getAll("filter")),
    });
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
