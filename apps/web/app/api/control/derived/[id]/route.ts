import { authorizeControlRequest } from "@/lib/auth/request";
import { getDerivedMetric, softDeleteDerivedMetric, updateDerivedMetric } from "@/lib/db/derived";
import { parseDerivedMetricDraft } from "@/lib/derived/draft";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:read");
    const includeHistory = new URL(request.url).searchParams.get("history") === "true";
    const { id } = await context.params;
    return getDerivedMetric(id, includeHistory);
  });
}

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    const revision = requiredRevision(body.revision);
    const { id } = await context.params;
    // Whether this mints a new immutable version or only bumps the revision is
    // the repository's decision, taken from the version-bearing signature.
    return updateDerivedMetric(id, revision, parseDerivedMetricDraft(body));
  });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const revision = requiredRevision(Number(new URL(request.url).searchParams.get("revision")));
    const { id } = await context.params;
    return softDeleteDerivedMetric(id, revision);
  });
}
