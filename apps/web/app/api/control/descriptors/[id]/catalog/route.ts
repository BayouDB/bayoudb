import { authorizeControlRequest } from "@/lib/auth/request";
import { parseCatalogFilters } from "@/lib/clickhouse/catalog";
import { listDescriptorSamples } from "@/lib/catalog/service";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "descriptor_samples:read");
    const id = (await context.params).id;
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get("limit");
    return listDescriptorSamples(id, {
      limit: rawLimit === null ? undefined : Number(rawLimit),
      filters: parseCatalogFilters(url.searchParams.getAll("filter")),
    });
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
