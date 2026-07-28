import { authorizeQueryRequest } from "@/lib/auth/query";
import { ApplicationError } from "@/lib/errors/application-error";
import { errorResponse } from "@/lib/errors/http";
import { resolveMetricVersions } from "@/lib/query/metadata";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request): Promise<Response> {
  try {
    await authorizeQueryRequest(request);
    const definitionId = new URL(request.url).searchParams.get("definitionId") ?? "";
    if (!UUID.test(definitionId)) throw new ApplicationError("validation", "Request validation failed", { definitionId: ["must be a UUID"] });
    const versions = await resolveMetricVersions({ definitionId, version: { mode: "all" } });
    return Response.json({ definitionId, versions }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
