import "server-only";

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { getDb, type Database } from "./client";
import type { KeyBindingEntry } from "./metadata-types";
import {
  descriptors,
  ingestionApiKeys,
  metricDefinitionDescriptors,
  metricDefinitions,
  metricDefinitionVersions,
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
    .where(isNull(descriptors.deletedAt))
    .orderBy(asc(descriptors.name), asc(descriptors.id), asc(metricDefinitions.name));

  const result = new Map<
    string,
    Omit<(typeof rows)[number], "definitionId" | "definitionName" | "definitionEnabled" | "definitionInheritsTimestamp">
      & { definitions: Array<{ id: string; name: string; enabled: boolean; inheritsTimestamp: boolean }> }
  >();
  for (const {
    definitionId,
    definitionName,
    definitionEnabled,
    definitionInheritsTimestamp,
    ...descriptor
  } of rows) {
    const item = result.get(descriptor.id) ?? { ...descriptor, definitions: [] };
    if (definitionId && definitionName && definitionEnabled !== null) {
      item.definitions.push({
        id: definitionId,
        name: definitionName,
        enabled: definitionEnabled,
        inheritsTimestamp: definitionInheritsTimestamp ?? false,
      });
    }
    result.set(descriptor.id, item);
  }
  return [...result.values()];
}

export async function listDefinitionsUsing(database: Database = getDb(), includeHistory = false) {
  const rows = await database
    .select({
      id: metricDefinitions.id,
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
    .innerJoin(metricDefinitionVersions, and(
      eq(metricDefinitionVersions.definitionId, metricDefinitions.id),
      ...(includeHistory ? [] : [eq(metricDefinitionVersions.isCurrent, true)]),
    ))
    .leftJoin(metricDefinitionDescriptors, eq(metricDefinitionDescriptors.definitionId, metricDefinitions.id))
    .leftJoin(descriptors, and(
      eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
      isNull(descriptors.deletedAt),
    ))
    .where(isNull(metricDefinitions.deletedAt))
    .orderBy(asc(metricDefinitions.name), asc(metricDefinitions.id), asc(metricDefinitionVersions.version), asc(descriptors.name));

  const result = new Map<string, Record<string, unknown> & { descriptors: Array<{ id: string; name: string; enabled: boolean; keyBinding?: KeyBindingEntry[] }> }>();
  for (const row of rows) {
    const key = `${row.id}:${row.metricId}`;
    const { descriptorId, descriptorName, descriptorEnabled, descriptorKeyBinding, ...definition } = row;
    const item = result.get(key) ?? { ...definition, descriptors: [] };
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
