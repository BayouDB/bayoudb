import "server-only";

import type { Definition, Descriptor, Namespace } from "@/components/console/api";
import type { DerivedView } from "@/components/console/derived-types";
import { authorizedNamespaceIds, requireNamespacePermission, requirePermission, type NamespacePermission } from "@/lib/auth/authorization";
import type { UserPrincipal } from "@/lib/auth/session";
import { getDefinitionUsing, listDefinitionsUsing, listDescriptorsUsing } from "@/lib/db/control-queries";
import type { DefinitionRow } from "@/lib/db/control-queries";
import { getDb } from "@/lib/db/client";
import { listDerivedMetricsUsing } from "@/lib/db/derived";
import { listNamespacesUsing } from "@/lib/db/namespaces";

function definitionOf(row: DefinitionRow): Definition {
  return {
    id: row.id,
    namespaceId: row.namespaceId,
    namespaceName: row.namespaceName,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    revision: row.revision,
    metricId: row.metricId,
    version: row.version,
    valueExpression: row.valueExpression,
    filterExpression: row.filterExpression,
    valueType: row.valueType,
    granularitySeconds: row.granularitySeconds,
    rowSource: row.rowSource,
    labels: row.labels,
    timestampSource: row.timestampSource,
    timestampPath: row.timestampPath,
    timestampEncoding: row.timestampEncoding,
    timestampFailurePolicy: row.timestampFailurePolicy,
    descriptors: row.descriptors,
    schedulingStatus: row.schedulingStatus,
  };
}
export function metricNamespaces(
  principal: UserPrincipal,
  permission: NamespacePermission = "definitions:read",
): Promise<Namespace[]> {
  requirePermission(principal, permission);
  return listNamespacesUsing(getDb(), authorizedNamespaceIds(principal, permission));
}

export async function metricDefinitions(principal: UserPrincipal, namespaceId: string): Promise<Definition[]> {
  requirePermission(principal, "definitions:read");
  requireNamespacePermission(principal, "definitions:read", namespaceId, "Namespace");
  return (await listDefinitionsUsing(getDb(), { namespaceId })).map(definitionOf);
}

/**
 * One definition by ID, at its current version. The owner is resolved before
 * the namespace grant is checked so an inaccessible object remains a 404.
 */
export async function metricDefinition(principal: UserPrincipal, definitionId: string): Promise<Definition | null> {
  requirePermission(principal, "definitions:read");
  const row = await getDefinitionUsing(getDb(), definitionId);
  if (!row) return null;
  requireNamespacePermission(principal, "definitions:read", row.namespaceId, "Metric definition");
  return definitionOf(row);
}

export async function derivedMetrics(principal: UserPrincipal, namespaceId: string): Promise<DerivedView[]> {
  requirePermission(principal, "definitions:read");
  requireNamespacePermission(principal, "definitions:read", namespaceId, "Namespace");
  const views = await listDerivedMetricsUsing(getDb(), { namespaceId });
  return views.map((view) => ({
    ...view,
    deletedAt: view.deletedAt?.toISOString() ?? null,
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  }));
}

export async function metricDescriptors(principal: UserPrincipal): Promise<Descriptor[]> {
  requirePermission(principal, "descriptors:read");
  const rows = await listDescriptorsUsing(getDb(), authorizedNamespaceIds(principal, "definitions:read"));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    selectors: row.selectors,
    enabled: row.enabled,
    samplingEnabled: row.samplingEnabled,
    samplingTtlHours: row.samplingTtlHours,
    revision: row.revision,
    timestampSource: row.timestampSource,
    timestampPath: row.timestampPath,
    timestampEncoding: row.timestampEncoding,
    timestampFailurePolicy: row.timestampFailurePolicy,
    definitions: row.definitions,
  }));
}
/**
 * Resolve a requested namespace against the authorized live list. An omitted
 * namespace selects the default (or first) live namespace; an explicit UUID
 * never falls back when it is absent or inaccessible.
 */
export function resolveNamespace(namespaces: Namespace[], requested: string | string[] | undefined): Namespace | null {
  if (requested === undefined) {
    return namespaces.find(({ isDefault }) => isDefault) ?? namespaces[0] ?? null;
  }
  const first = Array.isArray(requested) ? requested[0] : requested;
  return namespaces.find(({ id }) => id === first) ?? null;
}

export function firstParameter(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
