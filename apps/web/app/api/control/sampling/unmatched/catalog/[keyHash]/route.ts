import { eq } from "drizzle-orm";
import { authorizeControlRequest } from "@/lib/auth/request";
import { queryCatalogPayload } from "@/lib/clickhouse/catalog";
import { getDb } from "@/lib/db/client";
import { unmatchedSamplingConfig } from "@/lib/db/schema";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ keyHash: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "unmatched_samples:read");
    const [config] = await getDb().select({ sampleScopeId: unmatchedSamplingConfig.sampleScopeId })
      .from(unmatchedSamplingConfig).where(eq(unmatchedSamplingConfig.singleton, true));
    if (!config) throw new Error("unmatched_sampling_config singleton is missing");
    const { keyHash } = await context.params;
    return queryCatalogPayload("unmatched", config.sampleScopeId, keyHash);
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
