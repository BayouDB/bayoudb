import "server-only";

import type { Definition, Descriptor, Namespace } from "@/components/console/api";
import type { DerivedView } from "@/components/console/derived-types";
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

export function metricNamespaces(): Promise<Namespace[]> {
  return listNamespacesUsing(getDb());
}

export async function metricDefinitions(namespaceId: string): Promise<Definition[]> {
  return (await listDefinitionsUsing(getDb(), { namespaceId })).map(definitionOf);
}

/**
 * One definition by ID, at its current version. Edit and detail both learn the
 * namespace from the row rather than from the URL, so a stale `?namespace=` can
 * never be mistaken for a move request.
 */
export async function metricDefinition(definitionId: string): Promise<Definition | null> {
  const row = await getDefinitionUsing(getDb(), definitionId);
  return row ? definitionOf(row) : null;
}

/**
 * The repository speaks in `Date`; the client shares one wire type with the API
 * it refetches from, so timestamps are serialized here rather than leaving two
 * shapes for the same row.
 */
export async function derivedMetrics(namespaceId: string): Promise<DerivedView[]> {
  const views = await listDerivedMetricsUsing(getDb(), { namespaceId });
  return views.map((view) => ({
    ...view,
    deletedAt: view.deletedAt?.toISOString() ?? null,
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  }));
}

export async function metricDescriptors(): Promise<Descriptor[]> {
  const rows = await listDescriptorsUsing();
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
 * The namespace a request means, resolved against what actually exists. A
 * missing, malformed, or deleted UUID lands on the row marked `is_default` —
 * never on a hard-coded identifier, and never on an error page, because the
 * browser's job is to show *a* namespace.
 */
export function resolveNamespace(namespaces: Namespace[], requested: string | string[] | undefined): Namespace | null {
  const first = Array.isArray(requested) ? requested[0] : requested;
  return (
    namespaces.find(({ id }) => id === first) ??
    namespaces.find(({ isDefault }) => isDefault) ??
    namespaces[0] ??
    null
  );
}

export function firstParameter(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
