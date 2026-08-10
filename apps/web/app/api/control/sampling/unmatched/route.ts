import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { setUnmatchedSamplingUsing } from "@/lib/db/sampling";
import { unmatchedSamplingConfig } from "@/lib/db/schema";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request);
    requirePermission(principal, "unmatched_samples:read");
    const [config] = await getDb().select({
      enabled: unmatchedSamplingConfig.enabled,
      ttlHours: unmatchedSamplingConfig.ttlHours,
      sampleScopeId: unmatchedSamplingConfig.sampleScopeId,
      revision: unmatchedSamplingConfig.revision,
    }).from(unmatchedSamplingConfig).where(eq(unmatchedSamplingConfig.singleton, true));
    if (!config) throw new Error("unmatched_sampling_config singleton is missing");
    return config;
  });
}

export async function PATCH(request: Request): Promise<Response> {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    requirePermission(principal, "sampling:write");
    const body = await parseJsonObject(request);
    return setUnmatchedSamplingUsing(
      getDb(),
      {
        enabled: body.enabled as boolean,
        ttlHours: body.ttlHours as number,
      },
      requiredRevision(body.revision),
    );
  });
}
