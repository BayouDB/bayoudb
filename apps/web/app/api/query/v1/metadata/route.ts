import { authorizeQueryRequest } from "@/lib/auth/query";
import { ApplicationError } from "@/lib/errors/application-error";
import { errorResponse } from "@/lib/errors/http";
import { listQueryDefinitions, resolveMetricVersions } from "@/lib/query/metadata";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type QueryMetadataRouteDependencies = {
  authorize: typeof authorizeQueryRequest;
  list: typeof listQueryDefinitions;
  resolve: typeof resolveMetricVersions;
};

export async function GETUsing(request: Request, dependencies: QueryMetadataRouteDependencies): Promise<Response> {
  try {
    await dependencies.authorize(request);
    const definitionId = new URL(request.url).searchParams.get("definitionId");
    if (definitionId === null) {
      return Response.json(
        { definitions: await dependencies.list() },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (!UUID.test(definitionId)) throw new ApplicationError("validation", "Request validation failed", { definitionId: ["must be a UUID"] });
    const versions = await dependencies.resolve({ definitionId, version: { mode: "all" } });
    return Response.json({ definitionId, versions }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export function GET(request: Request): Promise<Response> {
  return GETUsing(request, {
    authorize: authorizeQueryRequest,
    list: listQueryDefinitions,
    resolve: resolveMetricVersions,
  });
}
