import { discoveryDescription } from "../db/catalog-description";
import { calculationMetadata } from "../derived/calculations";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import { getDb, type Database } from "../db/client";
import {
  classifyDependency,
  derivedStatusFrom,
  listDerivedVersionsUsing,
  derivedCatalogUsing,
  type DerivedDependencyIssue,
  type DerivedMetricStatus,
} from "../db/derived";
import { metricDefinitions, metricDefinitionVersions, namespaces } from "../db/schema";
import { notFound } from "../errors/application-error";
import type { MetricQuerySource, QuerySource } from "./contract";
import type { ResolvedMetricVersion } from "./types";
import type { ScopedLabelDeclaration } from "../db/metadata-types";

/** The public shape of a namespace on the query surface. */
export type NamespaceSummary = { id: string; name: string; isDefault: boolean };

/**
 * Discovery is a *narrower* view than authoring. A derived entry carries what a
 * caller needs to build a request — canonical dimensions, minimum bucket, unit,
 * a readable formula, and why it may be stale — and never the AST, the pinned
 * source UUIDs, the stored filter labels or values, or rendered SQL.
 */
export type QueryMetricCatalogItem = {
  kind: "metric";
  namespaceId: string;
  definitionId: string;
  name: string;
  description: string | null;
  descriptionOmitted?: boolean;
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
  analysis?: { timeMode?: "series" | "range"; notices: string[] };
  dependencyIssues: DiscoveryDependencyIssue[];
};

export type QueryDerivedCatalogItem = {
  kind: "derived_metric";
  namespaceId: string;
  definitionId: string;
  name: string;
  description: string | null;
  descriptionOmitted?: boolean;
  currentVersion: number;
  status: DerivedMetricStatus;
  minimumGranularitySeconds: number;
  dimensions: { id: string; name: string }[];
  outputUnit: string | null;
  formulaSummary: string;
  analysis?: { timeMode?: "series" | "range"; notices: string[] };
  dependencyIssues: DiscoveryDependencyIssue[];
};

export type QueryCatalogItem = QueryMetricCatalogItem | QueryDerivedCatalogItem;

function projectScopedLabels(labels: readonly ScopedLabelDeclaration[]): ResolvedMetricVersion["labels"] {
  return labels.map(({ name, path }) => ({ name, path }));
}
type MutableMetricCatalogItem = Omit<QueryMetricCatalogItem, "currentVersion"> & { currentVersion: number | null };

function publicIssue(issue: DerivedDependencyIssue): DiscoveryDependencyIssue {
  return {
    slot: issue.slot,
    alias: issue.alias,
    issue: issue.issue,
    ...(issue.unavailableReason ? { unavailableReason: issue.unavailableReason } : {}),
  };
}

/**
 * Every live namespace, default first. `scope` is the already-authorized
 * browser namespace set; query keys use `"all"`.
 */
export async function listNamespaceSummariesUsing(
  database: Database,
  scope: "all" | ReadonlySet<string> = "all",
): Promise<NamespaceSummary[]> {
  if (scope !== "all" && scope.size === 0) return [];
  return database
    .select({ id: namespaces.id, name: namespaces.name, isDefault: namespaces.isDefault })
    .from(namespaces)
    .where(and(
      isNull(namespaces.deletedAt),
      ...(scope === "all" ? [] : [inArray(namespaces.id, [...scope])]),
    ))
    .orderBy(sql`${namespaces.isDefault} DESC`, asc(sql`lower(btrim(${namespaces.name}))`), asc(namespaces.id));
}
/**
 * One namespace by ID. Catalog discovery passes `requireLive` because a browse
 * surface must only ever offer live scopes; explicit version history does not,
 * because a saved link pinning a numbered version has to keep resolving inside a
 * retired scope. Either way the ID must match exactly — a soft-deleted namespace
 * is reachable, never guessable.
 */
export async function getNamespaceSummaryUsing(
  database: Database,
  namespaceId: string,
  options: { requireLive: boolean },
): Promise<NamespaceSummary> {
  const [row] = await database
    .select({ id: namespaces.id, name: namespaces.name, isDefault: namespaces.isDefault })
    .from(namespaces)
    .where(and(
      eq(namespaces.id, namespaceId),
      ...(options.requireLive ? [isNull(namespaces.deletedAt)] : []),
    ));
  if (!row) throw notFound("Namespace");
  return row;
}

async function listMetricCatalogUsing(
  database: Database,
  namespaceId: string,
  currentOnly = false,
  ids?: string[],
): Promise<QueryMetricCatalogItem[]> {
  const rows = await database
    .select({
      namespaceId: metricDefinitions.namespaceId,
      definitionId: metricDefinitions.id,
      name: metricDefinitions.name,
      ...discoveryDescription(metricDefinitions.description, !!ids),
      sourceVersionId: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      labels: metricDefinitionVersions.labels,
      isCurrent: metricDefinitionVersions.isCurrent,
    })
    .from(metricDefinitions)
    .innerJoin(metricDefinitionVersions, eq(metricDefinitionVersions.definitionId, metricDefinitions.id))
    .where(and(isNull(metricDefinitions.deletedAt), eq(metricDefinitions.namespaceId, namespaceId),
      ids ? inArray(metricDefinitions.id, ids) : undefined,
      currentOnly ? eq(metricDefinitionVersions.isCurrent, true) : undefined))
    .orderBy(asc(metricDefinitions.name), asc(metricDefinitionVersions.version));

  const definitions = new Map<string, MutableMetricCatalogItem>();
  for (const row of rows) {
    const definition = definitions.get(row.definitionId) ?? {
      kind: "metric" as const,
      namespaceId: row.namespaceId,
      definitionId: row.definitionId,
      name: row.name,
      description: row.description,
      ...(row.descriptionOmitted ? { descriptionOmitted: true } : {}),
      currentVersion: null,
      versions: [],
    };
    definition.versions.push({
      definitionId: row.definitionId,
      sourceVersionId: row.sourceVersionId,
      version: row.version,
      valueType: row.valueType,
      granularitySeconds: row.granularitySeconds,
      labels: projectScopedLabels(row.labels),
    });
    if (row.isCurrent) definition.currentVersion = row.version;
    definitions.set(row.definitionId, definition);
  }

  return Array.from(definitions.values(), (definition) => {
    if (definition.currentVersion === null) throw new Error(`Definition ${definition.definitionId} has no current version`);
    return { ...definition, currentVersion: definition.currentVersion };
  });
}

async function listDerivedCatalogUsing(
  database: Database,
  namespaceId: string,
  definitionIds?: string[],
): Promise<QueryDerivedCatalogItem[]> {
  const views = await derivedCatalogUsing(database, namespaceId, definitionIds);
  return views.map((view) => ({
    kind: "derived_metric",
    namespaceId: view.namespaceId,
    definitionId: view.definitionId,
    name: view.name,
    description: view.description,
    ...(view.descriptionOmitted ? { descriptionOmitted: true } : {}),
    currentVersion: view.currentVersion.version,
    status: view.status,
    minimumGranularitySeconds: view.currentVersion.minimumGranularitySeconds,
    dimensions: view.currentVersion.outputDimensions.map(({ id, name }) => ({ id, name })),
    outputUnit: view.currentVersion.outputUnit,
    ...calculationMetadata(view.currentVersion.calculations),
    formulaSummary: view.currentVersion.formulaSummary,
    dependencyIssues: view.dependencyIssues.map(publicIssue),
  }));
}

export async function listQueryDefinitionsUsing(
  database: Database,
  namespaceId: string,
  currentOnly = false,
): Promise<QueryCatalogItem[]> {
  const [metrics, derived] = await Promise.all([
    listMetricCatalogUsing(database, namespaceId, currentOnly),
    listDerivedCatalogUsing(database, namespaceId),
  ]);
  // Name first, then kind, then UUID: the two catalogs may legitimately hold the
  // same name, and a picker has to order those two rows the same way every time.
  return [...metrics, ...derived].sort(
    (a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
      a.kind.localeCompare(b.kind) ||
      a.definitionId.localeCompare(b.definitionId),
  );
}

export function namespacePage(after: NamespaceSummary | undefined, size: number) {
  const cursor = after && sql`(NOT ${namespaces.isDefault}, ${namespaces.id}) > (${!after.isDefault}, ${after.id}::uuid)`;
  return getDb().select({ id: namespaces.id, name: namespaces.name, isDefault: namespaces.isDefault })
    .from(namespaces).where(and(isNull(namespaces.deletedAt), cursor))
    .orderBy(sql`${namespaces.isDefault} DESC`, asc(namespaces.id)).limit(size);
}

type CatalogKey = { kind: QueryCatalogItem["kind"]; id: string };

/** Use immutable kind and ID so renames cannot skip or repeat a page entry. */
export async function* definitionPages(namespaceId: string, evaluate: <T>(run: () => Promise<T>) => Promise<T>, size = 128) {
  let cursor: CatalogKey | undefined;
  for (;;) {
    const page = await evaluate(async () => {
      const database = getDb();
      const after = cursor ? sql`WHERE (kind, id) > (${cursor.kind}, ${cursor.id}::uuid)` : sql``;
      const keys = await database.execute<CatalogKey>(sql`
        SELECT * FROM (
          SELECT 'metric' AS kind, id FROM metric_definitions
          WHERE namespace_id = ${namespaceId} AND deleted_at IS NULL
          UNION ALL
          SELECT 'derived_metric', id FROM derived_metric_definitions
          WHERE namespace_id = ${namespaceId} AND deleted_at IS NULL
        ) AS catalog ${after}
        ORDER BY kind, id LIMIT ${size}`);
      const ids = (kind: CatalogKey["kind"]) => keys.filter(k => k.kind === kind).map(k => k.id);
      const base = ids("metric"), derived = ids("derived_metric");
      const rows = [
        ...(base.length ? await listMetricCatalogUsing(database, namespaceId, true, base) : []),
        ...(derived.length ? await listDerivedCatalogUsing(database, namespaceId, derived) : []),
      ];
      const byKey = new Map(rows.map(row => [row.kind + row.definitionId, row]));
      return { keys, byKey };
    });
    for (const key of page.keys) {
      cursor = key;
      const row = page.byKey.get(key.kind + key.id);
      if (row) yield row;
    }
    if (page.keys.length < size) return;
  }
}

export type VersionPage = { after: number; size: number };

export async function resolveMetricVersionsUsing(
  database: Database,
  namespaceId: string,
  source: Pick<MetricQuerySource, "definitionId" | "version">,
  page?: VersionPage,
): Promise<ResolvedMetricVersion[]> {
  // Membership is required in every mode. Pairing a real definition UUID with
  // the wrong namespace resolves to nothing, so the caller sees a not-found
  // rather than learning that the object exists in a scope it did not name.
  const conditions = [
    eq(metricDefinitions.id, source.definitionId),
    eq(metricDefinitions.namespaceId, namespaceId),
  ];
  // `current` needs a live definition *and* a live namespace. Explicit history —
  // a version number, or the full `all` list — may reach either soft-deleted,
  // because a retained version is exactly what a saved dashboard link points at.
  if (source.version.mode === "current") {
    conditions.push(
      isNull(metricDefinitions.deletedAt),
      isNull(namespaces.deletedAt),
      eq(metricDefinitionVersions.isCurrent, true),
    );
  }
  if (source.version.mode === "number") conditions.push(eq(metricDefinitionVersions.version, source.version.number));

  if (page) conditions.push(gt(metricDefinitionVersions.version, page.after));
  const query = database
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
    .innerJoin(namespaces, eq(namespaces.id, metricDefinitions.namespaceId))
    .where(and(...conditions))
    .orderBy(asc(metricDefinitionVersions.version));
  const rows = await (page ? query.limit(page.size) : query);
  return rows.map((row) => ({
    ...row,
    labels: projectScopedLabels(row.labels),
  }));
}

/**
 * Explicit version discovery for one source. Namespace, kind, and definition are
 * all required together: a definition UUID alone cannot say which catalog it
 * belongs to or which scope may see it, and guessing either would let a UUID
 * from elsewhere read as an empty history instead of a caller mistake.
 */
export async function listVersionMetadataUsing(
  database: Database,
  namespaceId: string,
  source: Pick<QuerySource, "kind" | "definitionId">,
  page?: VersionPage,
): Promise<ResolvedMetricVersion[] | QueryDerivedVersionMetadata[]> {
  if (source.kind === "metric") {
    const versions = await resolveMetricVersionsUsing(database, namespaceId, {
      definitionId: source.definitionId,
      version: { mode: "all" },
    }, page);
    if (!versions.length) {
      if (!page?.after) throw notFound("Metric definition");
      // The cursor may have been issued before a namespace move. A retired
      // definition still belongs to its original scope and retains history.
      const [member] = await database.select({ id: metricDefinitions.id })
        .from(metricDefinitions)
        .where(and(eq(metricDefinitions.id, source.definitionId), eq(metricDefinitions.namespaceId, namespaceId)));
      if (!member) throw notFound("Metric definition");
    }
    return versions;
  }
  const versions = await listDerivedVersionsUsing(database, namespaceId, source.definitionId, page);
  return versions.map(({ view, enabled, probes }) => {
    const issues = probes.map(classifyDependency).filter((issue): issue is DerivedDependencyIssue => issue !== null);
    return {
      sourceVersionId: view.sourceVersionId,
      version: view.version,
      status: derivedStatusFrom(enabled, issues),
      minimumGranularitySeconds: view.minimumGranularitySeconds,
      dimensions: view.outputDimensions.map(({ id, name }) => ({ id, name })),
      outputUnit: view.outputUnit,
      ...calculationMetadata(view.calculations),
      formulaSummary: view.formulaSummary,
      dependencyIssues: issues.map(publicIssue),
    };
  });
}

export function listNamespaceSummaries(scope: "all" | ReadonlySet<string> = "all") {
  return listNamespaceSummariesUsing(getDb(), scope);
}

export function getNamespaceSummary(namespaceId: string, options: { requireLive: boolean }) {
  return getNamespaceSummaryUsing(getDb(), namespaceId, options);
}

export function listQueryDefinitions(namespaceId: string, currentOnly = false) {
  return listQueryDefinitionsUsing(getDb(), namespaceId, currentOnly);
}

export function resolveMetricVersions(
  namespaceId: string,
  source: Pick<MetricQuerySource, "definitionId" | "version">,
  page?: VersionPage,
) {
  return resolveMetricVersionsUsing(getDb(), namespaceId, source, page);
}

export function listVersionMetadata(namespaceId: string, source: Pick<QuerySource, "kind" | "definitionId">, page?: VersionPage) {
  return listVersionMetadataUsing(getDb(), namespaceId, source, page);
}
