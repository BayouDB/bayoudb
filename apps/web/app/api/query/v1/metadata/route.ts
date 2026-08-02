import { authorizeQueryRequest } from "@/lib/auth/query";
import { ApplicationError } from "@/lib/errors/application-error";
import { errorResponse } from "@/lib/errors/http";
import { listQueryDefinitions, listVersionMetadata } from "@/lib/query/metadata";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type QueryMetadataRouteDependencies = {
  authorize: typeof authorizeQueryRequest;
  list: typeof listQueryDefinitions;
  listVersions: typeof listVersionMetadata;
};

export async function GETUsing(request: Request, dependencies: QueryMetadataRouteDependencies): Promise<Response> {
  try {
    await dependencies.authorize(request);
    const parameters = new URL(request.url).searchParams;
    const kind = parameters.get("kind");
    const definitionId = parameters.get("definitionId");
    if (kind === null && definitionId === null) {
      return Response.json(
        { definitions: await dependencies.list() },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    // Both or neither. A definition UUID alone cannot say which catalog it
    // belongs to, and guessing would let a derived UUID read as an empty
    // metric history rather than as a caller mistake.
    if (kind !== "metric" && kind !== "derived_metric") {
      throw new ApplicationError("validation", "Request validation failed", { kind: ["must be metric or derived_metric"] });
    }
    if (definitionId === null || !UUID.test(definitionId)) {
      throw new ApplicationError("validation", "Request validation failed", { definitionId: ["must be a UUID"] });
    }
    const versions = await dependencies.listVersions({ kind, definitionId });
    return Response.json({ kind, definitionId, versions }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export function GET(request: Request): Promise<Response> {
  return GETUsing(request, {
    authorize: authorizeQueryRequest,
    list: listQueryDefinitions,
    listVersions: listVersionMetadata,
  });
}
