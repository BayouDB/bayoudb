import "server-only";

import {
  and,
  asc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";

import { getDb, type Database } from "../db/client";
import { getDefinitionUsing } from "../db/control-queries";
import { getDerivedMetricUsing } from "../db/derived";
import {
  derivedMetricDefinitions,
  descriptors,
  metricDefinitions,
  namespaces,
} from "../db/schema";
import { validationError } from "../errors/application-error";

export const DEFAULT_MCP_PAGE_SIZE = 25;
export const MAX_MCP_PAGE_SIZE = 100;

type Cursor = { name: string; id: string; kind?: "base" | "derived" };

type PageRequest = {
  search?: string;
  cursor?: string;
  limit?: number;
};

export type Page<T> = {
  items: T[];
  nextCursor: string | null;
};

function pageSize(value: number | undefined): number {
  const limit = value ?? DEFAULT_MCP_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MCP_PAGE_SIZE) {
    throw validationError({ limit: [`must be a whole number from 1 through ${MAX_MCP_PAGE_SIZE}`] });
  }
  return limit;
}

function decodeCursor(value: string | undefined, kindRequired = false): Cursor | null {
  if (value === undefined) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      typeof decoded !== "object"
      || decoded === null
      || typeof (decoded as Cursor).name !== "string"
      || typeof (decoded as Cursor).id !== "string"
      || (kindRequired
        && (decoded as Cursor).kind !== "base"
        && (decoded as Cursor).kind !== "derived")
    ) {
      throw new Error("invalid cursor shape");
    }
    return decoded as Cursor;
  } catch {
    throw validationError({ cursor: ["must be a cursor returned by this tool"] });
  }
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function afterCursor(
  name: AnyColumn,
  id: AnyColumn,
  cursor: Cursor | null,
  kind?: "base" | "derived",
): SQL | undefined {
  if (!cursor) return undefined;
  return or(
    gt(name, cursor.name),
    and(eq(name, cursor.name), gt(id, cursor.id)),
    ...(kind && cursor.kind
      ? [and(
        eq(name, cursor.name),
        eq(id, cursor.id),
        sql`${kind} > ${cursor.kind}`,
      )]
      : []),
  );
}

function searchCondition(column: AnyColumn, search: string | undefined): SQL | undefined {
  const value = search?.trim();
  if (!value) return undefined;
  return ilike(column, `%${value.replaceAll("%", "\\%").replaceAll("_", "\\_")}%`);
}

function compareCatalogRows(
  left: { name: string; id: string; kind: "base" | "derived" },
  right: { name: string; id: string; kind: "base" | "derived" },
): number {
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return left.kind < right.kind ? -1 : left.kind === right.kind ? 0 : 1;
}

export async function listMcpNamespacesUsing(
  database: Database,
  request: PageRequest = {},
  authorizedNamespaceIds: "all" | ReadonlySet<string> = "all",
): Promise<Page<{
  id: string;
  name: string;
  isDefault: boolean;
  revision: number;
}>> {
  const limit = pageSize(request.limit);
  const cursor = decodeCursor(request.cursor);
  const namespaceFilter = authorizedNamespaceIds === "all"
    ? undefined
    : authorizedNamespaceIds.size > 0
      ? inArray(namespaces.id, [...authorizedNamespaceIds])
      : sql`false`;
  const rows = await database
    .select({
      id: namespaces.id,
      name: namespaces.name,
      isDefault: namespaces.isDefault,
      revision: namespaces.revision,
    })
    .from(namespaces)
    .where(and(
      isNull(namespaces.deletedAt),
      namespaceFilter,
      searchCondition(namespaces.name, request.search),
      afterCursor(namespaces.name, namespaces.id, cursor),
    ))
    .orderBy(asc(namespaces.name), asc(namespaces.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last
      ? encodeCursor({ name: last.name, id: last.id })
      : null,
  };
}

export function listMcpNamespaces(
  request: PageRequest = {},
  authorizedNamespaceIds: "all" | ReadonlySet<string> = "all",
) {
  return listMcpNamespacesUsing(getDb(), request, authorizedNamespaceIds);
}

export type McpMetricSummary = {
  kind: "base" | "derived";
  definitionId: string;
  namespaceId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  revision: number;
  status: string;
  currentVersion: { id: string; version: number };
};

export async function listMcpMetricsUsing(
  database: Database,
  request: PageRequest & {
    namespaceId: string;
    kind?: "base" | "derived";
  },
): Promise<Page<McpMetricSummary>> {
  const limit = pageSize(request.limit);
  const cursor = decodeCursor(request.cursor, true);
  const queryLimit = limit + 1;
  const [baseRows, derivedRows] = await Promise.all([
    request.kind === "derived"
      ? Promise.resolve([])
      : database
        .select({ id: metricDefinitions.id, name: metricDefinitions.name })
        .from(metricDefinitions)
        .where(and(
          eq(metricDefinitions.namespaceId, request.namespaceId),
          isNull(metricDefinitions.deletedAt),
          searchCondition(metricDefinitions.name, request.search),
          afterCursor(metricDefinitions.name, metricDefinitions.id, cursor, "base"),
        ))
        .orderBy(asc(metricDefinitions.name), asc(metricDefinitions.id))
        .limit(queryLimit),
    request.kind === "base"
      ? Promise.resolve([])
      : database
        .select({ id: derivedMetricDefinitions.id, name: derivedMetricDefinitions.name })
        .from(derivedMetricDefinitions)
        .where(and(
          eq(derivedMetricDefinitions.namespaceId, request.namespaceId),
          isNull(derivedMetricDefinitions.deletedAt),
          searchCondition(derivedMetricDefinitions.name, request.search),
          afterCursor(
            derivedMetricDefinitions.name,
            derivedMetricDefinitions.id,
            cursor,
            "derived",
          ),
        ))
        .orderBy(asc(derivedMetricDefinitions.name), asc(derivedMetricDefinitions.id))
        .limit(queryLimit),
  ]);

  const candidates = [
    ...baseRows.map((row) => ({ ...row, kind: "base" as const })),
    ...derivedRows.map((row) => ({ ...row, kind: "derived" as const })),
  ].sort(compareCatalogRows).slice(0, queryLimit);
  const items = await Promise.all(candidates.slice(0, limit).map(async (candidate) => {
    if (candidate.kind === "base") {
      const view = await getDefinitionUsing(database, candidate.id);
      if (!view) throw new Error(`bounded base metric ${candidate.id} disappeared`);
      return {
        kind: "base" as const,
        definitionId: view.id,
        namespaceId: view.namespaceId,
        name: view.name,
        description: view.description,
        enabled: view.enabled,
        revision: view.revision,
        status: view.schedulingStatus,
        currentVersion: { id: view.metricId, version: view.version },
      };
    }
    const view = await getDerivedMetricUsing(database, candidate.id);
    return {
      kind: "derived" as const,
      definitionId: view.definitionId,
      namespaceId: view.namespaceId,
      name: view.name,
      description: view.description,
      enabled: view.enabled,
      revision: view.revision,
      status: view.status,
      currentVersion: {
        id: view.currentVersion.sourceVersionId,
        version: view.currentVersion.version,
      },
    };
  }));
  const last = candidates[Math.min(limit, candidates.length) - 1];
  return {
    items,
    nextCursor: candidates.length > limit && last
      ? encodeCursor({ name: last.name, id: last.id, kind: last.kind })
      : null,
  };
}

export function listMcpMetrics(request: PageRequest & {
  namespaceId: string;
  kind?: "base" | "derived";
}) {
  return listMcpMetricsUsing(getDb(), request);
}

export type McpDescriptorSummary = {
  id: string;
  name: string;
  enabled: boolean;
  revision: number;
  selectorCount: number;
  sampling: { enabled: boolean; ttlHours: number };
};

export async function listMcpDescriptorsUsing(
  database: Database,
  request: PageRequest = {},
): Promise<Page<McpDescriptorSummary>> {
  const limit = pageSize(request.limit);
  const cursor = decodeCursor(request.cursor);
  const rows = await database
    .select({
      id: descriptors.id,
      name: descriptors.name,
      enabled: descriptors.enabled,
      revision: descriptors.revision,
      selectorCount: sql<number>`jsonb_array_length(${descriptors.selectors})`,
      samplingEnabled: descriptors.samplingEnabled,
      samplingTtlHours: descriptors.samplingTtlHours,
    })
    .from(descriptors)
    .where(and(
      isNull(descriptors.deletedAt),
      searchCondition(descriptors.name, request.search),
      afterCursor(descriptors.name, descriptors.id, cursor),
    ))
    .orderBy(asc(descriptors.name), asc(descriptors.id))
    .limit(limit + 1);
  const pageRows = rows.slice(0, limit);
  const items = pageRows.map((row) => ({
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    revision: row.revision,
    selectorCount: Number(row.selectorCount),
    sampling: { enabled: row.samplingEnabled, ttlHours: row.samplingTtlHours },
  }));
  const last = pageRows.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last
      ? encodeCursor({ name: last.name, id: last.id })
      : null,
  };
}

export function listMcpDescriptors(request: PageRequest = {}) {
  return listMcpDescriptorsUsing(getDb(), request);
}
