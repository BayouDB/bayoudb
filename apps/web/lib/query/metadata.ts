import "server-only";

import { and, asc, eq, isNull } from "drizzle-orm";

import { getDb, type Database } from "../db/client";
import { metricDefinitions, metricDefinitionVersions } from "../db/schema";
import type { QueryRequest } from "./contract";
import type { ResolvedMetricVersion } from "./types";

export type QueryDefinitionCatalogItem = {
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  versions: ResolvedMetricVersion[];
};
type MutableQueryDefinitionCatalogItem = Omit<QueryDefinitionCatalogItem, "currentVersion"> & {
  currentVersion: number | null;
};

export async function listQueryDefinitionsUsing(database: Database): Promise<QueryDefinitionCatalogItem[]> {
  const rows = await database
    .select({
      definitionId: metricDefinitions.id,
      name: metricDefinitions.name,
      description: metricDefinitions.description,
      metricId: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      labels: metricDefinitionVersions.labels,
      isCurrent: metricDefinitionVersions.isCurrent,
    })
    .from(metricDefinitions)
    .innerJoin(metricDefinitionVersions, eq(metricDefinitionVersions.definitionId, metricDefinitions.id))
    .where(isNull(metricDefinitions.deletedAt))
    .orderBy(asc(metricDefinitions.name), asc(metricDefinitionVersions.version));

  const definitions = new Map<string, MutableQueryDefinitionCatalogItem>();
  for (const row of rows) {
    const definition = definitions.get(row.definitionId) ?? {
      definitionId: row.definitionId,
      name: row.name,
      description: row.description,
      currentVersion: null,
      versions: [],
    };
    definition.versions.push({
      definitionId: row.definitionId,
      metricId: row.metricId,
      version: row.version,
      valueType: row.valueType,
      granularitySeconds: row.granularitySeconds,
      labels: row.labels,
    });
    if (row.isCurrent) definition.currentVersion = row.version;
    definitions.set(row.definitionId, definition);
  }

  return Array.from(definitions.values(), (definition) => {
    if (definition.currentVersion === null) throw new Error(`Definition ${definition.definitionId} has no current version`);
    return { ...definition, currentVersion: definition.currentVersion };
  });
}

export async function resolveMetricVersionsUsing(
  database: Database,
  request: Pick<QueryRequest, "definitionId" | "version">,
): Promise<ResolvedMetricVersion[]> {
  const explicit = request.version.mode === "number";
  const conditions = [eq(metricDefinitions.id, request.definitionId)];
  if (!explicit) conditions.push(isNull(metricDefinitions.deletedAt));
  if (request.version.mode === "current") conditions.push(eq(metricDefinitionVersions.isCurrent, true));
  if (request.version.mode === "number") conditions.push(eq(metricDefinitionVersions.version, request.version.number));

  return database
    .select({
      definitionId: metricDefinitions.id,
      metricId: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      labels: metricDefinitionVersions.labels,
    })
    .from(metricDefinitions)
    .innerJoin(metricDefinitionVersions, eq(metricDefinitionVersions.definitionId, metricDefinitions.id))
    .where(and(...conditions))
    .orderBy(asc(metricDefinitionVersions.version));
}

export function listQueryDefinitions() {
  return listQueryDefinitionsUsing(getDb());
}

export function resolveMetricVersions(request: Pick<QueryRequest, "definitionId" | "version">) {
  return resolveMetricVersionsUsing(getDb(), request);
}
