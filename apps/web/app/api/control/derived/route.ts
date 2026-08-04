import { authorizeControlRequest } from "@/lib/auth/request";
import { createDerivedMetric, listDerivedMetrics } from "@/lib/db/derived";
import { parseDerivedMetricDraft } from "@/lib/derived/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredUuid } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:read");
    const parameters = new URL(request.url).searchParams;
    const namespaceId = requiredUuid(parameters.get("namespaceId"), "namespaceId");
    const includeHistory = parameters.get("history") === "true";
    return { definitions: await listDerivedMetrics({ namespaceId, includeHistory }) };
  });
}

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    return createDerivedMetric(parseDerivedMetricDraft(body));
  });
}
