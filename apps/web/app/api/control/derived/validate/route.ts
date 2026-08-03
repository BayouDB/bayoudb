import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { parseDerivedMetricDraft } from "@/lib/derived/draft";
import { validateDraftUsing } from "@/lib/derived/preview";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

/**
 * Diagnostics are a 200: the wizard asks this question about drafts it knows
 * are incomplete, and a 4xx would make "still being authored" indistinguishable
 * from "you sent nonsense". Only malformed transport is a client error.
 *
 * This endpoint answers one question — "could this be published?" — so the mode
 * is fixed. Preview readiness is decided by `/preview` itself, per stage.
 */
export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    const draft = parseDerivedMetricDraft(body.draft);
    return validateDraftUsing(getDb(), draft, "publish");
  });
}
