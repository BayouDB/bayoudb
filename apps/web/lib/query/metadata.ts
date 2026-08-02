import "server-only";

import { and, asc, eq, isNull } from "drizzle-orm";

import { getDb, type Database } from "../db/client";
import {
  classifyDependency,
  derivedStatusFrom,
  listDerivedVersionsUsing,
  listDerivedMetricsUsing,
  type DerivedDependencyIssue,
  type DerivedMetricStatus,
} from "../db/derived";
import { metricDefinitions, metricDefinitionVersions } from "../db/schema";
import type { MetricQuerySource, QuerySource } from "./contract";
import type { ResolvedMetricVersion } from "./types";

/**
 * Discovery is a *narrower* view than authoring. A derived entry carries what a
 * caller needs to build a request — canonical dimensions, minimum bucket, unit,
 * a readable formula, and why it may be stale — and never the AST, the pinned
 * source UUIDs, the stored filter labels or values, or rendered SQL.
 */
export type QueryMetricCatalogItem = {
  kind: "metric";
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  versions: ResolvedMetricVersion[];
};

export type DiscoveryDependencyIssue = {
  slot: number;
  alias: string;
  issue: DerivedDependencyIssue["issue"];
  unavailableReason?: DerivedDependencyIssue["unavailableReason"];
};

export type QueryDerivedVersionMetadata = {
  sourceVersionId: string;
  version: number;
  status: DerivedMetricStatus;
  minimumGranularitySeconds: number;
  dimensions: { id: string; name: string }[];
  outputUnit: string | null;
  formulaSummary: string;
  dependencyIssues: DiscoveryDependencyIssue[];
};

export type QueryDerivedCatalogItem = {
  kind: "derived_metric";
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  status: DerivedMetricStatus;
  minimumGranularitySeconds: number;
  dimensions: { id: string; name: string }[];
  outputUnit: string | null;
  formulaSummary: string;
  dependencyIssues: DiscoveryDependencyIssue[];
};

export type QueryCatalogItem = QueryMetricCatalogItem | QueryDerivedCatalogItem;

type MutableMetricCatalogItem = Omit<QueryMetricCatalogItem, "currentVersion"> & { currentVersion: number | null };

function publicIssue(issue: DerivedDependencyIssue): DiscoveryDependencyIssue {
  return {
    slot: issue.slot,
    alias: issue.alias,
    issue: issue.issue,
    ...(issue.unavailableReason ? { unavailableReason: issue.unavailableReason } : {}),
  };
}

async function listMetricCatalogUsing(database: Database): Promise<QueryMetricCatalogItem[]> {
  const rows = await database
    .select({
      definitionId: metricDefinitions.id,
      name: metricDefinitions.name,
      description: metricDefinitions.description,
      sourceVersionId: metricDefinitionVersions.id,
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

  const definitions = new Map<string, MutableMetricCatalogItem>();
  for (const row of rows) {
    const definition = definitions.get(row.definitionId) ?? {
      kind: "metric" as const,
      definitionId: row.definitionId,
      name: row.name,
      description: row.description,
      currentVersion: null,
      versions: [],
    };
    definition.versions.push({
      definitionId: row.definitionId,
      sourceVersionId: row.sourceVersionId,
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

async function listDerivedCatalogUsing(database: Database): Promise<QueryDerivedCatalogItem[]> {
  const views = await listDerivedMetricsUsing(database);
  return views.map((view) => ({
    kind: "derived_metric",
    definitionId: view.definitionId,
    name: view.name,
    description: view.description,
    currentVersion: view.currentVersion.version,
    status: view.status,
    minimumGranularitySeconds: view.currentVersion.minimumGranularitySeconds,
    dimensions: view.currentVersion.outputDimensions.map(({ id, name }) => ({ id, name })),
    outputUnit: view.currentVersion.outputUnit,
    formulaSummary: view.currentVersion.formulaSummary,
    dependencyIssues: view.dependencyIssues.map(publicIssue),
  }));
}

export async function listQueryDefinitionsUsing(database: Database): Promise<QueryCatalogItem[]> {
  const [metrics, derived] = await Promise.all([
    listMetricCatalogUsing(database),
    listDerivedCatalogUsing(database),
  ]);
  return [...metrics, ...derived].sort((a, b) => a.name.localeCompare(b.name) || a.definitionId.localeCompare(b.definitionId));
}

export async function resolveMetricVersionsUsing(
  database: Database,
  source: Pick<MetricQuerySource, "definitionId" | "version">,
): Promise<ResolvedMetricVersion[]> {
  const explicit = source.version.mode === "number";
  const conditions = [eq(metricDefinitions.id, source.definitionId)];
  if (!explicit) conditions.push(isNull(metricDefinitions.deletedAt));
  if (source.version.mode === "current") conditions.push(eq(metricDefinitionVersions.isCurrent, true));
  if (source.version.mode === "number") conditions.push(eq(metricDefinitionVersions.version, source.version.number));

  return database
    .select({
      definitionId: metricDefinitions.id,
      sourceVersionId: metricDefinitionVersions.id,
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

/**
 * Explicit version discovery for one source. Both the kind and the definition
 * are required together: the old definition-only resolver could not say which
 * catalog the UUID belonged to, and guessing would let a derived UUID read as
 * an empty metric history.
 */
export async function listVersionMetadataUsing(
  database: Database,
  source: Pick<QuerySource, "kind" | "definitionId">,
): Promise<ResolvedMetricVersion[] | QueryDerivedVersionMetadata[]> {
  if (source.kind === "metric") {
    return resolveMetricVersionsUsing(database, { definitionId: source.definitionId, version: { mode: "all" } });
  }
  // Explicit history may resolve a soft-deleted logical definition: a saved
  // dashboard link pins a version, and the authorization boundary is what
  // decides whether the caller may see it at all.
  const versions = await listDerivedVersionsUsing(database, source.definitionId);
  return versions.map(({ view, enabled, probes }) => {
    const issues = probes.map(classifyDependency).filter((issue): issue is DerivedDependencyIssue => issue !== null);
    return {
      sourceVersionId: view.sourceVersionId,
      version: view.version,
      status: derivedStatusFrom(enabled, issues),
      minimumGranularitySeconds: view.minimumGranularitySeconds,
      dimensions: view.outputDimensions.map(({ id, name }) => ({ id, name })),
      outputUnit: view.outputUnit,
      formulaSummary: view.formulaSummary,
      dependencyIssues: issues.map(publicIssue),
    };
  });
}

export function listQueryDefinitions() {
  return listQueryDefinitionsUsing(getDb());
}

export function resolveMetricVersions(source: Pick<MetricQuerySource, "definitionId" | "version">) {
  return resolveMetricVersionsUsing(getDb(), source);
}

export function listVersionMetadata(source: Pick<QuerySource, "kind" | "definitionId">) {
  return listVersionMetadataUsing(getDb(), source);
}
