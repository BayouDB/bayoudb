import { tenantQueryRoute } from "@/lib/auth/tenant";
import { authorizeQueryRequest } from "@/lib/auth/query";
import { authorizedNamespaceIds, requireNamespacePermission, requirePermission } from "@/lib/auth/authorization";
import { ApplicationError } from "@/lib/errors/application-error";
import { errorResponse } from "@/lib/errors/http";
import {
  getNamespaceSummary,
  listNamespaceSummaries,
  listQueryDefinitions,
  listVersionMetadata,
} from "@/lib/query/metadata";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KNOWN_PARAMETERS = ["namespaceId", "kind", "definitionId"];

export type QueryMetadataRouteDependencies = {
  authorize: typeof authorizeQueryRequest;
  listNamespaces: typeof listNamespaceSummaries;
  getNamespace: typeof getNamespaceSummary;
  list: typeof listQueryDefinitions;
  listVersions: typeof listVersionMetadata;
};

function validation(fields: Record<string, string[]>): ApplicationError {
  return new ApplicationError("validation", "Request validation failed", fields);
}

/**
 * Three envelopes, no partial combinations:
 *
 *   - no parameters                                → every live namespace
 *   - `namespaceId`                                → that namespace and its catalog
 *   - `namespaceId` + `kind` + `definitionId`      → that object's versions
 *
 * A caller that supplies `kind` without `definitionId`, or either without a
 * namespace, has a bug rather than an intent worth guessing at: a definition UUID
 * alone names neither the catalog it belongs to nor the scope allowed to see it.
 */
export async function GETUsing(request: Request, dependencies: QueryMetadataRouteDependencies): Promise<Response> {
  try {
    const principal = await dependencies.authorize(request);
    const namespaceScope = principal.kind === "user"
      ? authorizedNamespaceIds(principal, "queries:read")
      : "all";
    const parameters = new URL(request.url).searchParams;
    const unknown = [...parameters.keys()].filter((key) => !KNOWN_PARAMETERS.includes(key)).sort();
    if (unknown.length) throw validation({ [unknown[0]!]: ["is not a supported parameter"] });

    const namespaceId = parameters.get("namespaceId");
    const kind = parameters.get("kind");
    const definitionId = parameters.get("definitionId");
    const headers = { "Cache-Control": "private, no-store" };

    if (namespaceId === null) {
      if (kind !== null || definitionId !== null) throw validation({ namespaceId: ["is required with kind or definitionId"] });
      if (principal.kind === "user") requirePermission(principal, "queries:read");
      return Response.json({ namespaces: await dependencies.listNamespaces(namespaceScope) }, { headers });
    }
    if (!UUID.test(namespaceId)) throw validation({ namespaceId: ["must be a UUID"] });
    if (principal.kind === "user") {
      requireNamespacePermission(principal, "queries:read", namespaceId, "Namespace");
    }

    if (kind === null && definitionId === null) {
      const [namespace, definitions] = await Promise.all([
        dependencies.getNamespace(namespaceId, { requireLive: true }),
        dependencies.list(namespaceId),
      ]);
      return Response.json({ namespace, definitions }, { headers });
    }
    if (kind !== "metric" && kind !== "derived_metric") {
      throw validation({ kind: ["must be metric or derived_metric"] });
    }
    if (definitionId === null || !UUID.test(definitionId)) {
      throw validation({ definitionId: ["must be a UUID"] });
    }
    // The namespace summary is fetched even for the version branch so a caller
    // reading history always learns which scope answered. It deliberately allows
    // a retired scope: explicit history is the one place a soft-deleted namespace
    // stays reachable, and only when both IDs are named exactly.
    const [namespace, versions] = await Promise.all([
      dependencies.getNamespace(namespaceId, { requireLive: false }),
      dependencies.listVersions(namespaceId, { kind, definitionId }),
    ]);
    return Response.json({ namespace, kind, definitionId, versions }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

export function GET(request: Request): Promise<Response> {
  return tenantQueryRoute(request, async () => {
    return GETUsing(request, {
      authorize: authorizeQueryRequest,
      listNamespaces: listNamespaceSummaries,
      getNamespace: getNamespaceSummary,
      list: listQueryDefinitions,
      listVersions: listVersionMetadata,
    });
  });
}
