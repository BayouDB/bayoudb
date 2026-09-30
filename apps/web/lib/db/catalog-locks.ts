import "server-only";

import { asc, inArray, sql } from "drizzle-orm";

import type { DatabaseTransaction } from "./client";
import { derivedMetricDefinitions, metricDefinitions, namespaces } from "./schema";

/**
 * One name a mutation intends to occupy or release, expressed the way its
 * authoritative partial unique index is: a namespace name is scoped to the whole
 * organization, a base or derived name is scoped to one namespace, and the two
 * catalogs are independent of each other.
 */
export type CatalogNameLockKey =
  | { kind: "namespace"; name: string }
  | { kind: "metric" | "derived_metric"; namespaceId: string; name: string };

/**
 * Everything one catalog write touches, in the shape the shared lock protocol
 * needs. Names come first because a duplicate is decided before any row exists;
 * rows follow so a liveness or membership check cannot be invalidated between
 * reading it and writing.
 */
export type NamespaceMutationScope = {
  nameLocks?: readonly CatalogNameLockKey[];
  namespaceIds: readonly string[];
  sourceDefinitionIds?: readonly string[];
  mutation?: { kind: "metric" | "derived_metric"; definitionId: string };
};

/**
 * Ask Postgres for the advisory lock IDs of a set of name keys.
 *
 * Canonicalization happens in the database, with the same `lower(btrim(...))`
 * the indexes use, so a JavaScript approximation can never disagree with the
 * constraint that actually decides the winner. The returned IDs — not the
 * pre-hash strings — are what gets sorted and deduplicated: two different names
 * that collide in `hashtextextended` then merely over-serialize, whereas sorting
 * the strings and hashing afterwards could hand two transactions the same pair
 * of locks in opposite orders and deadlock.
 */
async function nameLockIds(
  tx: DatabaseTransaction,
  keys: readonly CatalogNameLockKey[],
): Promise<string[]> {
  if (!keys.length) return [];
  const values = sql.join(
    keys.map((key) => sql`(
      ${key.kind},
      ${key.kind === "namespace" ? "" : key.namespaceId},
      ${key.name}
    )`),
    sql`, `,
  );
  const rows = (await tx.execute(sql`
    SELECT DISTINCT hashtextextended(
      current_setting('bayou.tenant_id') || ':' || key.kind || ':' || key.namespace_id || ':' || lower(btrim(key.name)), 0
    )::text AS "lockId"
    FROM (VALUES ${values}) AS key(kind, namespace_id, name)
    ORDER BY 1
  `)) as unknown as { lockId: string }[];
  // `ORDER BY 1` sorts the rendered text, which is not numeric order for a
  // signed bigint, so the numeric sort that the protocol depends on is applied
  // here over the exact values Postgres computed.
  return rows.map((row) => row.lockId).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
}

/**
 * Take every lock one catalog write needs, in one globally consistent order:
 * name locks by ascending lock ID, then namespace rows, source base rows, and
 * finally the mutated row, each by ascending UUID. Any two concurrent writers
 * therefore contend on the first shared object rather than deadlocking on a
 * second one acquired in the opposite direction.
 *
 * These locks make check-then-write sequences safe; they do not decide
 * uniqueness. The partial unique indexes remain authoritative, and a violation
 * still surfaces through the shared constraint translator.
 */
export async function lockNamespaceMutationScopeUsing(
  tx: DatabaseTransaction,
  scope: NamespaceMutationScope,
): Promise<void> {
  for (const lockId of await nameLockIds(tx, scope.nameLocks ?? [])) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockId}::bigint)`);
  }

  const namespaceIds = [...new Set(scope.namespaceIds)];
  if (namespaceIds.length) {
    await tx
      .select({ id: namespaces.id })
      .from(namespaces)
      .where(inArray(namespaces.id, namespaceIds))
      .orderBy(asc(namespaces.id))
      .for("update");
  }

  // A base definition pinned by a derived metric is read to decide whether a
  // move is legal, so it is locked before that decision, not after.
  const sourceIds = [...new Set(scope.sourceDefinitionIds ?? [])].filter(
    (id) => !(scope.mutation?.kind === "metric" && scope.mutation.definitionId === id),
  );
  if (sourceIds.length) {
    await tx
      .select({ id: metricDefinitions.id })
      .from(metricDefinitions)
      .where(inArray(metricDefinitions.id, sourceIds))
      .orderBy(asc(metricDefinitions.id))
      .for("update");
  }

  if (scope.mutation) {
    const table = scope.mutation.kind === "metric" ? metricDefinitions : derivedMetricDefinitions;
    await tx
      .select({ id: table.id })
      .from(table)
      .where(inArray(table.id, [scope.mutation.definitionId]))
      .for("update");
  }
}
