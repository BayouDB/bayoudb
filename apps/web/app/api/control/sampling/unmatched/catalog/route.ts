import { eq } from "drizzle-orm";
import { authorizeControlRequest } from "@/lib/auth/request";
import { parseCatalogFilters, queryCatalog } from "@/lib/clickhouse/catalog";
import { getDb } from "@/lib/db/client";
import { unmatchedSamplingConfig } from "@/lib/db/schema";
import { controlHandler } from "@/lib/errors/http";

export async function GET(request: Request): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "unmatched_samples:read");
    const [config] = await getDb().select({ sampleScopeId: unmatchedSamplingConfig.sampleScopeId })
      .from(unmatchedSamplingConfig).where(eq(unmatchedSamplingConfig.singleton, true));
    if (!config) throw new Error("unmatched_sampling_config singleton is missing");
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get("limit");
    return queryCatalog("unmatched", config.sampleScopeId, {
      limit: rawLimit === null ? undefined : Number(rawLimit),
      filters: parseCatalogFilters(url.searchParams.getAll("filter")),
    });
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
