import { authorizeControlRequest } from "@/lib/auth/request";
import { queryAvailableRecommendationEvidence } from "@/lib/clickhouse/recommendation-evidence";
import { getDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
import { listSuggestionsUsing } from "@/lib/recommendations/persistence";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "suggestions:read");
    const scope = new URL(request.url).searchParams.get("scope") ?? undefined;
    const suggestions = await listSuggestionsUsing(getDb(), scope);
    const evidenceIds = suggestions.flatMap(({ evidenceSampleIds }) => evidenceSampleIds);
    const available = await queryAvailableRecommendationEvidence(evidenceIds);
    return { suggestions: suggestions.map((suggestion) => ({
      ...suggestion,
      evidenceAvailable: suggestion.evidenceSampleIds.some((id) => available.has(id)),
      evidenceStatus: suggestion.evidenceSampleIds.some((id) => available.has(id)) ? "available" as const : "unavailable" as const,
    })) };
  });
}
