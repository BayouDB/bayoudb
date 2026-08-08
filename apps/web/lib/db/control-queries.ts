import "server-only";

import { and, asc, count, desc, eq, isNull, sql, type SQL } from "drizzle-orm";

import { getDb, type Database } from "./client";
import { rowSourceFromColumns } from "./row-sources";
import type { KeyBindingEntry, ScopedLabelDeclaration, RowSource } from "./metadata-types";
import {
  derivedMetricDefinitions,
  descriptors,
  ingestionApiKeys,
  metricDefinitionDescriptors,
  metricDefinitions,
  metricDefinitionVersions,
  namespaces,
} from "./schema";

export async function listDescriptorsUsing(database: Database = getDb()) {
  const rows = await database
    .select({
      id: descriptors.id,
      name: descriptors.name,
      selectors: descriptors.selectors,
      enabled: descriptors.enabled,
      samplingEnabled: descriptors.samplingEnabled,
      samplingTtlHours: descriptors.samplingTtlHours,
      revision: descriptors.revision,
      createdAt: descriptors.createdAt,
      updatedAt: descriptors.updatedAt,
      timestampSource: descriptors.timestampSource,
      timestampPath: descriptors.timestampPath,
      timestampEncoding: descriptors.timestampEncoding,
      timestampFailurePolicy: descriptors.timestampFailurePolicy,
      definitionId: metricDefinitions.id,
      definitionName: metricDefinitions.name,
      definitionEnabled: metricDefinitions.enabled,
      // Descriptors themselves stay namespace-free — one event identity may
      // schedule metrics in several namespaces — but a reference to a metric has
      // to name where that metric lives, or two namespaces holding the same
      // metric name read as one row.
      definitionNamespaceId: metricDefinitions.namespaceId,
      definitionNamespaceName: namespaces.name,
      // A null override on the current version is the sole marker of
      // inheritance, so descriptor review can name exactly which attached
      // metrics a default change will re-version instead of warning about
      // metrics that carry their own explicit policy.
      definitionInheritsTimestamp: sql<boolean>`${metricDefinitionVersions.timestampSource} IS NULL`,
    })
    .from(descriptors)
    .leftJoin(metricDefinitionDescriptors, eq(metricDefinitionDescriptors.descriptorId, descriptors.id))
    .leftJoin(metricDefinitions, and(
      eq(metricDefinitions.id, metricDefinitionDescriptors.definitionId),
      isNull(metricDefinitions.deletedAt),
    ))
    .leftJoin(metricDefinitionVersions, and(
      eq(metricDefinitionVersions.definitionId, metricDefinitions.id),
      eq(metricDefinitionVersions.isCurrent, true),
    ))
    .leftJoin(namespaces, eq(namespaces.id, metricDefinitions.namespaceId))
    .where(isNull(descriptors.deletedAt))
    .orderBy(asc(descriptors.name), asc(descriptors.id), asc(metricDefinitions.name));

  const result = new Map<
    string,
    Omit<
      (typeof rows)[number],
      | "definitionId"
      | "definitionName"
      | "definitionEnabled"
      | "definitionInheritsTimestamp"
      | "definitionNamespaceId"
      | "definitionNamespaceName"
    > & {
      definitions: Array<{
        id: string;
        name: string;
        namespaceId: string;
        namespaceName: string;
        enabled: boolean;
        inheritsTimestamp: boolean;
      }>;
    }
  >();
  for (const {
    definitionId,
    definitionName,
    definitionEnabled,
    definitionInheritsTimestamp,
    definitionNamespaceId,
    definitionNamespaceName,
    ...descriptor
  } of rows) {
    const item = result.get(descriptor.id) ?? { ...descriptor, definitions: [] };
    if (definitionId && definitionName && definitionEnabled !== null && definitionNamespaceId && definitionNamespaceName) {
      item.definitions.push({
        id: definitionId,
        name: definitionName,
        namespaceId: definitionNamespaceId,
        namespaceName: definitionNamespaceName,
        enabled: definitionEnabled,
        inheritsTimestamp: definitionInheritsTimestamp ?? false,
      });
    }
    result.set(descriptor.id, item);
  }
  return [...result.values()];
}
export type DefinitionRow = {
  id: string;
  namespaceId: string;
  namespaceName: string;
  name: string;
  description: string | null;
  enabled: boolean;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
  metricId: string;
  version: number;
  valueExpression: string;
  filterExpression: string | null;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  rowSource: RowSource;
  labels: ScopedLabelDeclaration[];
  timestampSource: "wall_clock" | "field" | null;
  timestampPath: string | null;
  timestampEncoding: "epoch_seconds" | "epoch_millis" | "iso8601" | null;
  timestampFailurePolicy: "wall_clock_fallback" | "reject_output" | null;
  isCurrent: boolean;
  schedulingStatus: "disabled" | "scheduled" | "unscheduled";
  descriptors: Array<{ id: string; name: string; enabled: boolean; keyBinding?: KeyBindingEntry[] }>;
};

/**
 * Every definition row matching `conditions`, one per `(definition, version)`
 * pair, with its descriptor associations folded in. Scope is always the caller's
 * to supply: a global read is what made a name collision look like a single
 * flat catalog, and there is no default namespace fallback here.
 */
async function definitionRows(
  database: Database,
  conditions: SQL[],
  includeHistory: boolean,
): Promise<DefinitionRow[]> {
  const rows = await database
    .select({
      id: metricDefinitions.id,
      namespaceId: metricDefinitions.namespaceId,
      namespaceName: namespaces.name,
      name: metricDefinitions.name,
      description: metricDefinitions.description,
      enabled: metricDefinitions.enabled,
      revision: metricDefinitions.revision,
      createdAt: metricDefinitions.createdAt,
      updatedAt: metricDefinitions.updatedAt,
      metricId: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueExpression: metricDefinitionVersions.valueExpression,
      filterExpression: metricDefinitionVersions.filterExpression,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      rowSourceKind: metricDefinitionVersions.rowSourceKind,
      rowSourcePath: metricDefinitionVersions.rowSourcePath,
      labels: metricDefinitionVersions.labels,
      timestampSource: metricDefinitionVersions.timestampSource,
      timestampPath: metricDefinitionVersions.timestampPath,
      timestampEncoding: metricDefinitionVersions.timestampEncoding,
      timestampFailurePolicy: metricDefinitionVersions.timestampFailurePolicy,
      isCurrent: metricDefinitionVersions.isCurrent,
      descriptorId: descriptors.id,
      descriptorName: descriptors.name,
      descriptorEnabled: descriptors.enabled,
      descriptorKeyBinding: metricDefinitionDescriptors.keyBinding,
    })
    .from(metricDefinitions)
    .innerJoin(namespaces, eq(namespaces.id, metricDefinitions.namespaceId))
    .innerJoin(metricDefinitionVersions, and(
      eq(metricDefinitionVersions.definitionId, metricDefinitions.id),
      ...(includeHistory ? [] : [eq(metricDefinitionVersions.isCurrent, true)]),
    ))
    .leftJoin(metricDefinitionDescriptors, eq(metricDefinitionDescriptors.definitionId, metricDefinitions.id))
    .leftJoin(descriptors, and(
      eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
      isNull(descriptors.deletedAt),
    ))
    .where(and(isNull(metricDefinitions.deletedAt), ...conditions))
    .orderBy(asc(metricDefinitions.name), asc(metricDefinitions.id), asc(metricDefinitionVersions.version), asc(descriptors.name));

  const result = new Map<string, DefinitionRow>();
  for (const row of rows) {
    const key = `${row.id}:${row.metricId}`;
    const {
      descriptorId,
      descriptorName,
      descriptorEnabled,
      descriptorKeyBinding,
      rowSourceKind,
      rowSourcePath,
      ...definition
    } = row;
    const item: DefinitionRow = result.get(key) ?? {
      ...definition,
      rowSource: rowSourceFromColumns({ rowSourceKind, rowSourcePath }, `definition ${row.id} version ${row.version}`),
      descriptors: [],
      schedulingStatus: "unscheduled",
    };
    if (descriptorId && descriptorName && descriptorEnabled !== null) {
      // An unbound association leaves `keyBinding` absent rather than null, so the
      // console renders "every value on this index" from a missing property and
      // never has to distinguish null from an empty binding.
      item.descriptors.push({
        id: descriptorId,
        name: descriptorName,
        enabled: descriptorEnabled,
        ...(descriptorKeyBinding ? { keyBinding: descriptorKeyBinding } : {}),
      });
    }
    item.schedulingStatus = !row.enabled
      ? "disabled"
      : item.descriptors.some((descriptor) => descriptor.enabled) ? "scheduled" : "unscheduled";
    result.set(key, item);
  }
  return [...result.values()];
}

export async function listDefinitionsUsing(
  database: Database,
  options: { namespaceId: string; includeHistory?: boolean },
): Promise<DefinitionRow[]> {
  return definitionRows(
    database,
    [eq(metricDefinitions.namespaceId, options.namespaceId)],
    options.includeHistory ?? false,
  );
}

/**
 * One definition by ID, always at its current version. Detail and edit both
 * need exactly one row and learn the namespace from it, so neither can treat a
 * URL parameter as authority over where a metric actually lives. Version history
 * remains the plural read with `includeHistory`.
 */
export async function getDefinitionUsing(
  database: Database,
  definitionId: string,
): Promise<DefinitionRow | null> {
  const [row] = await definitionRows(database, [eq(metricDefinitions.id, definitionId)], false);
  return row ?? null;
}

/**
 * The counts and attention items the console rail shows. It is deliberately
 * namespace-wide: the rail is a deployment-level summary, and an unscheduled
 * metric is worth surfacing whichever namespace it sits in — so each one carries
 * the namespace a reader needs to navigate to it.
 */
export type MetricCatalogNavigationSummary = {
  metricCount: number;
  derivedMetricCount: number;
  scheduledMetricCount: number;
  disabledMetricCount: number;
  unscheduledMetrics: Array<{ id: string; name: string; namespaceId: string; namespaceName: string }>;
  latestEnabledMetric: { definitionId: string; metricId: string; name: string; namespaceId: string } | null;
};

export async function getMetricCatalogNavigationSummaryUsing(
  database: Database = getDb(),
): Promise<MetricCatalogNavigationSummary> {
  const [metricRows, derivedRows, latestEnabledRows] = await Promise.all([
    database
      .select({
        id: metricDefinitions.id,
        name: metricDefinitions.name,
        namespaceId: metricDefinitions.namespaceId,
        namespaceName: namespaces.name,
        enabled: metricDefinitions.enabled,
        // A metric is scheduled when at least one *enabled* descriptor reaches
        // it; a disabled association schedules nothing.
        scheduled: sql<boolean>`bool_or(${descriptors.enabled} IS TRUE)`,
      })
      .from(metricDefinitions)
      .innerJoin(namespaces, eq(namespaces.id, metricDefinitions.namespaceId))
      .leftJoin(metricDefinitionDescriptors, eq(metricDefinitionDescriptors.definitionId, metricDefinitions.id))
      .leftJoin(descriptors, and(
        eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
        isNull(descriptors.deletedAt),
      ))
      .where(isNull(metricDefinitions.deletedAt))
      .groupBy(metricDefinitions.id, metricDefinitions.name, metricDefinitions.namespaceId, namespaces.name, metricDefinitions.enabled)
      .orderBy(asc(metricDefinitions.name), asc(metricDefinitions.id)),
    database
      .select({ total: count() })
      .from(derivedMetricDefinitions)
      .where(isNull(derivedMetricDefinitions.deletedAt)),
    database
      .select({
        definitionId: metricDefinitions.id,
        metricId: metricDefinitionVersions.id,
        name: metricDefinitions.name,
        namespaceId: metricDefinitions.namespaceId,
      })
      .from(metricDefinitions)
      .innerJoin(metricDefinitionVersions, and(
        eq(metricDefinitionVersions.definitionId, metricDefinitions.id),
        eq(metricDefinitionVersions.isCurrent, true),
      ))
      .where(and(eq(metricDefinitions.enabled, true), isNull(metricDefinitions.deletedAt)))
      .orderBy(desc(metricDefinitions.updatedAt), desc(metricDefinitions.id))
      .limit(1),
  ]);

  const unscheduledMetrics = metricRows
    .filter((row) => row.enabled && !row.scheduled)
    .map(({ id, name, namespaceId, namespaceName }) => ({ id, name, namespaceId, namespaceName }));
  return {
    metricCount: metricRows.length,
    derivedMetricCount: Number(derivedRows[0]?.total ?? 0),
    scheduledMetricCount: metricRows.filter((row) => row.enabled && row.scheduled).length,
    disabledMetricCount: metricRows.filter((row) => !row.enabled).length,
    unscheduledMetrics,
    latestEnabledMetric: latestEnabledRows[0] ?? null,
  };
}

export async function listIngestionApiKeysUsing(database: Database = getDb()) {
  return database
    .select({
      id: ingestionApiKeys.id,
      name: ingestionApiKeys.name,
      keyPrefix: ingestionApiKeys.keyPrefix,
      createdAt: ingestionApiKeys.createdAt,
      revokedAt: ingestionApiKeys.revokedAt,
    })
    .from(ingestionApiKeys)
    .orderBy(asc(ingestionApiKeys.createdAt), asc(ingestionApiKeys.id));
}
