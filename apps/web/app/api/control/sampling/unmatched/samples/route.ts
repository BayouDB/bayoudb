import { eq } from "drizzle-orm";
import { authorizeControlRequest } from "@/lib/auth/request";
import { querySamples } from "@/lib/clickhouse/samples";
import { getDb } from "@/lib/db/client";
import { unmatchedSamplingConfig } from "@/lib/db/schema";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";

export async function GET(request: Request): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "unmatched_samples:read");
    const [config] = await getDb().select({ sampleScopeId: unmatchedSamplingConfig.sampleScopeId })
      .from(unmatchedSamplingConfig).where(eq(unmatchedSamplingConfig.singleton, true));
    if (!config) throw new Error("unmatched_sampling_config singleton is missing");
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (limit !== undefined && !Number.isInteger(limit)) throw validationError({ limit: ["must be a whole number"] });
    return querySamples("unmatched", config.sampleScopeId, limit, url.searchParams.get("cursor"));
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
