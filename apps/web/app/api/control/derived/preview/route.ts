import { authorizeControlRequest } from "@/lib/auth/request";
import { previewDerivedMetric } from "@/lib/derived/workflows";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

/**
 * Preview runs the *production* builder against an unpersisted draft, once.
 * Nothing is written, no separate input series is fetched, and no arithmetic
 * happens here — the projection already carries each raw input value, and for
 * the calculation stage the missing-input flag beside the final value.
 *
 * `stage` is required and has no default. The two stages ask genuinely
 * different questions and are validated by different rules: alignment executes
 * no formula and therefore accepts a draft that has none, while calculation
 * demands a complete AST. A default would silently pick one of them and hand
 * back a validation failure for the other.
 */
export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    return previewDerivedMetric({
      stage: body.stage,
      draft: body.draft,
      query: body.query,
    });
  });
}
