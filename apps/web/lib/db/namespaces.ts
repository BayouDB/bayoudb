import { and, asc, count, eq, inArray, isNull, sql } from "drizzle-orm";

import { conflict, lifecycleConflict, notFound } from "../errors/application-error";
import { withCatalogConstraints } from "./catalog-constraints";
import { lockNamespaceMutationScopeUsing } from "./catalog-locks";
import { getDb, type Database, type DatabaseTransaction } from "./client";
import { derivedMetricDefinitions, metricDefinitions, namespaces, roleNamespaces } from "./schema";

export type NamespaceView = {
  id: string;
  name: string;
  isDefault: boolean;
  revision: number;
  metricCount: number;
  derivedMetricCount: number;
};

/**
 * A namespace nobody may rename or delete. The seeded row is what every caller
 * resolves "default" through — an unconfigured Grafana target, a new query, a
 * browser URL with no namespace — so it has to stay reachable under its known
 * name for as long as the deployment exists.
 */
const DEFAULT_IS_IMMUTABLE = "The default namespace cannot be renamed or deleted";

/**
 * Live definition counts per namespace, as one grouped read per catalog. They
 * are what makes a delete safe to offer and what the console shows beside a
 * name, so a soft-deleted definition deliberately does not count: its name is
 * already released and it no longer blocks anything.
 */
async function liveCounts(
  database: Database | DatabaseTransaction,
): Promise<{ metrics: Map<string, number>; derived: Map<string, number> }> {
  const [metricRows, derivedRows] = await Promise.all([
    database
      .select({ namespaceId: metricDefinitions.namespaceId, total: count() })
      .from(metricDefinitions)
      .where(isNull(metricDefinitions.deletedAt))
      .groupBy(metricDefinitions.namespaceId),
    database
      .select({ namespaceId: derivedMetricDefinitions.namespaceId, total: count() })
      .from(derivedMetricDefinitions)
      .where(isNull(derivedMetricDefinitions.deletedAt))
      .groupBy(derivedMetricDefinitions.namespaceId),
  ]);
  return {
    metrics: new Map(metricRows.map((row) => [row.namespaceId, Number(row.total)])),
    derived: new Map(derivedRows.map((row) => [row.namespaceId, Number(row.total)])),
  };
}

export async function listNamespacesUsing(
  database: Database = getDb(),
  scope: "all" | ReadonlySet<string> = "all",
): Promise<NamespaceView[]> {
  if (scope !== "all" && scope.size === 0) return [];
  const [rows, counts] = await Promise.all([
    database
      .select({
        id: namespaces.id,
        name: namespaces.name,
        isDefault: namespaces.isDefault,
        revision: namespaces.revision,
      })
      .from(namespaces)
      .where(and(
        isNull(namespaces.deletedAt),
        ...(scope === "all" ? [] : [inArray(namespaces.id, [...scope])]),
      ))
      // The default sorts first because it is where an unscoped caller lands;
      // everything else is ordered the way its uniqueness is decided, with the
      // UUID as the final tiebreaker so the list is total.
      .orderBy(sql`${namespaces.isDefault} DESC`, asc(sql`lower(btrim(${namespaces.name}))`), asc(namespaces.id)),
    liveCounts(database),
  ]);
  return rows.map((row) => ({
    ...row,
    metricCount: counts.metrics.get(row.id) ?? 0,
    derivedMetricCount: counts.derived.get(row.id) ?? 0,
  }));
}

/**
 * Read one live namespace row under a row lock, or fail the way its caller
 * needs: a missing or soft-deleted row is a 404, and a revision that has moved
 * is a 409 the operator can resolve by refetching.
 */
async function lockedNamespace(
  tx: DatabaseTransaction,
  id: string,
  expectedRevision: number,
): Promise<{ id: string; name: string; isDefault: boolean; revision: number }> {
  const [row] = await tx
    .select({
      id: namespaces.id,
      name: namespaces.name,
      isDefault: namespaces.isDefault,
      revision: namespaces.revision,
    })
    .from(namespaces)
    .where(and(eq(namespaces.id, id), isNull(namespaces.deletedAt)))
    .for("update");
  if (!row) throw notFound("Namespace");
  if (row.revision !== expectedRevision) throw conflict("Namespace was changed by another request");
  return row;
}

export async function createNamespaceUsing(database: Database, name: string): Promise<NamespaceView> {
  return withCatalogConstraints(() =>
    database.transaction(async (tx) => {
      await lockNamespaceMutationScopeUsing(tx, { nameLocks: [{ kind: "namespace", name }], namespaceIds: [] });
      const [row] = await tx
        .insert(namespaces)
        .values({ name })
        .returning({
          id: namespaces.id,
          name: namespaces.name,
          isDefault: namespaces.isDefault,
          revision: namespaces.revision,
        });
      if (!row) throw new Error("failed to create namespace");
      // A namespace is empty the instant it exists; no read can tell us
      // otherwise inside the transaction that created it.
      return { ...row, metricCount: 0, derivedMetricCount: 0 };
    }),
  );
}

export async function renameNamespaceUsing(
  database: Database,
  id: string,
  expectedRevision: number,
  name: string,
): Promise<NamespaceView> {
  return withCatalogConstraints(() =>
    database.transaction(async (tx) => {
      // Both names are locked: the one being taken and the one being released,
      // so a concurrent writer racing for either sees this transaction first.
      const [existing] = await tx
        .select({ name: namespaces.name })
        .from(namespaces)
        .where(and(eq(namespaces.id, id), isNull(namespaces.deletedAt)));
      await lockNamespaceMutationScopeUsing(tx, {
        nameLocks: [
          { kind: "namespace", name },
          ...(existing ? [{ kind: "namespace" as const, name: existing.name }] : []),
        ],
        namespaceIds: [id],
      });
      const current = await lockedNamespace(tx, id, expectedRevision);
      if (current.isDefault) throw lifecycleConflict(DEFAULT_IS_IMMUTABLE);
      const [row] = await tx
        .update(namespaces)
        .set({ name, revision: sql`${namespaces.revision} + 1`, updatedAt: new Date() })
        .where(and(eq(namespaces.id, id), eq(namespaces.revision, expectedRevision)))
        .returning({
          id: namespaces.id,
          name: namespaces.name,
          isDefault: namespaces.isDefault,
          revision: namespaces.revision,
        });
      if (!row) throw conflict("Namespace was changed by another request");
      const counts = await liveCounts(tx);
      return {
        ...row,
        metricCount: counts.metrics.get(row.id) ?? 0,
        derivedMetricCount: counts.derived.get(row.id) ?? 0,
      };
    }),
  );
}

/**
 * Soft-delete an empty non-default namespace. It is a soft delete because a
 * soft-deleted definition keeps its foreign key and stays reachable through the
 * explicit-version rules; hard-deleting the scope would strand that history.
 */
export async function softDeleteNamespaceUsing(
  database: Database,
  id: string,
  expectedRevision: number,
): Promise<{ namespaceId: string; revision: number }> {
  return database.transaction(async (tx) => {
    await lockNamespaceMutationScopeUsing(tx, { namespaceIds: [id] });
    const current = await lockedNamespace(tx, id, expectedRevision);
    if (current.isDefault) throw lifecycleConflict(DEFAULT_IS_IMMUTABLE);
    const counts = await liveCounts(tx);
    const metricCount = counts.metrics.get(id) ?? 0;
    const derivedMetricCount = counts.derived.get(id) ?? 0;
    if (metricCount || derivedMetricCount) {
      throw lifecycleConflict("Namespace must be empty before it can be deleted", {
        metricCount,
        derivedMetricCount,
      });
    }
    const [row] = await tx
      .update(namespaces)
      .set({ deletedAt: new Date(), revision: sql`${namespaces.revision} + 1`, updatedAt: new Date() })
      .where(and(eq(namespaces.id, id), eq(namespaces.revision, expectedRevision), isNull(namespaces.deletedAt)))
      .returning({ id: namespaces.id, revision: namespaces.revision });
    if (!row) throw conflict("Namespace was changed by another request");
    await tx.delete(roleNamespaces).where(eq(roleNamespaces.namespaceId, row.id));
    return { namespaceId: row.id, revision: row.revision };
  });
}

/**
 * The namespace an unscoped caller means. Every URL and wire contract carries a
 * UUID, so this is the one place that turns "default" into an identifier — and
 * it reads the `is_default` marker rather than any hard-coded value.
 */
export async function getDefaultNamespaceUsing(
  database: Database | DatabaseTransaction,
): Promise<{ id: string; name: string; isDefault: true }> {
  const [row] = await database
    .select({ id: namespaces.id, name: namespaces.name })
    .from(namespaces)
    .where(and(eq(namespaces.isDefault, true), isNull(namespaces.deletedAt)));
  if (!row) throw new Error("the default namespace is missing");
  return { ...row, isDefault: true };
}

/**
 * Assert inside a write transaction that a draft names a live namespace. The
 * check belongs in the same transaction as the write because a namespace can be
 * soft-deleted between validating a request body and persisting it.
 */
export async function assertLiveNamespaceUsing(
  tx: DatabaseTransaction,
  namespaceId: string,
): Promise<void> {
  const [row] = await tx
    .select({ id: namespaces.id })
    .from(namespaces)
    .where(and(eq(namespaces.id, namespaceId), isNull(namespaces.deletedAt)));
  if (!row) throw notFound("Namespace");
}
export function listNamespaces(scope: "all" | ReadonlySet<string> = "all") {
  return listNamespacesUsing(getDb(), scope);
}
