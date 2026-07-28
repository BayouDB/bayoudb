import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { aiRecommendationSettings } from "@/lib/db/schema";
import { controlHandler } from "@/lib/errors/http";
import { setAiConsentUsing } from "@/lib/recommendations/persistence";
import { AI_DISCLOSURE, DISCLOSURE_VERSION } from "@/lib/recommendations/types";
import { parseJsonObject } from "@/lib/validation/request";
import { eq } from "drizzle-orm";

type Context = { params: Promise<{ scope: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "ai_settings:write");
    const { scope } = await context.params;
    const [setting] = await getDb().select().from(aiRecommendationSettings).where(eq(aiRecommendationSettings.scopeKey, scope));
    return {
      scope,
      enabled: setting?.enabled ?? false,
      consentedAt: setting?.consentedAt ?? null,
      disclosureVersion: DISCLOSURE_VERSION,
      disclosure: AI_DISCLOSURE,
    };
  });
}

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "ai_settings:write", true);
    const body = await parseJsonObject(request);
    const { scope } = await context.params;
    await setAiConsentUsing(getDb(), { scopeKey: scope, enabled: body.enabled as boolean });
    return { scope, enabled: body.enabled, disclosureVersion: DISCLOSURE_VERSION };
  });
}
