import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import { ApplicationError, conflict, lifecycleConflict, notFound } from "../errors/application-error";
import { normalizeStaticPath } from "../validation/static-path";
import { getDb, type Database, type DatabaseTransaction } from "./client";
import {
  isKeySelector,
  type DescriptorSelector,
  type TaggedScalar,
  type TimestampSource,
} from "./metadata-types";
import {
  aiRecommendationSettings,
  descriptors,
  metricDefinitionDescriptors,
  metricDefinitions,
  metricDefinitionVersions,
  recommendationJobs,
} from "./schema";
import { lockSchedulingInvariant } from "./scheduling-invariant";
import {
  type SnapshotMutationResult,
  withSnapshotMutationUsing,
} from "./snapshot-transaction";
import {
  timestampColumns,
  timestampIdentitiesEqual,
  timestampPoliciesEqual,
  timestampSourceFromColumns,
} from "./timestamps";
import { rowSourceColumns, rowSourceFromColumns } from "./row-sources";

export type DescriptorMutation = {
  descriptorId: string;
  revision: number;
};

export type DescriptorAssociationMutation = {
  definitionId: string;
  descriptorId: string;
};

export type CreateDescriptor = {
  name: string;
  selectors: DescriptorSelector[];
  /**
   * The default timestamp policy every metric scheduled through this
   * descriptor inherits unless it carries its own override. Required, because
   * an inheriting metric must resolve to exactly one policy and there is no
   * deployment-wide fallback to fall back to.
   */
  timestampSource: TimestampSource;
};

export type EditDescriptor = CreateDescriptor;

const DECIMAL_MAX_MANTISSA = BigInt("79228162514264337593543950335");
const CANONICAL_DECIMAL = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;

export function isCanonicalDecimal(value: string): boolean {
  if (!CANONICAL_DECIMAL.test(value)) return false;
  if (value.startsWith("-0") && !/[1-9]/.test(value)) return false;

  const unsigned = value.startsWith("-") ? value.slice(1) : value;
  const [integer, fraction] = unsigned.split(".");
  if (fraction?.endsWith("0") || (fraction?.length ?? 0) > 28) return false;

  return BigInt(`${integer}${fraction ?? ""}`) <= DECIMAL_MAX_MANTISSA;
}

/**
 * Whether `value` is a tagged scalar in the single form the control plane,
 * Postgres JSONB, and the engine snapshot all agree on.
 *
 * Numbers are canonical decimal *text*; a JavaScript `number` is never
 * accepted. The catalog holds integers beyond 2^53 and decimals JS cannot
 * round-trip, and a rounded scalar is worse than a rejected one — it looks
 * saved and then silently never matches the event that produced it.
 *
 * Shared by descriptor match selectors and association index bindings so the
 * two cannot drift on what `{"type":"number"}` is allowed to hold.
 */
export function isTaggedScalar(value: unknown): value is TaggedScalar {
  if (!value || typeof value !== "object" || !("type" in value)) return false;
  const scalar = value as { type: unknown; value?: unknown };
  switch (scalar.type) {
    case "null":
      return true;
    case "string":
      return typeof scalar.value === "string";
    case "boolean":
      return typeof scalar.value === "boolean";
    case "number":
      return typeof scalar.value === "string" && isCanonicalDecimal(scalar.value);
    default:
      return false;
  }
}

function validateDescriptor(input: CreateDescriptor): CreateDescriptor {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new ApplicationError("validation", "descriptor name must not be empty", { name: ["must be a non-empty string"] });
  if (!Array.isArray(input.selectors) || input.selectors.length === 0) {
    throw new ApplicationError("validation", "descriptor must have at least one selector", { selectors: ["must be a non-empty array"] });
  }

  const selectors = input.selectors.map((selector): DescriptorSelector => {
    if (!selector || typeof selector !== "object") {
      throw new ApplicationError("validation", "descriptor selector must be an object", { selectors: ["must contain selector objects"] });
    }
    const path = normalizeStaticPath(selector.path, "selectors.path");
    // A key selector is the absence of `expected`, so it is persisted with no
    // such property — not `null`, and not a key holding `undefined` that JSONB
    // serialization would have to invent a meaning for. An explicit `null`
    // still falls through to the tagged-scalar check below and is rejected.
    if (!("expected" in selector) || isKeySelector(selector)) return { path };
    const expected = selector.expected;
    if (!expected || typeof expected !== "object" || !("type" in expected)) {
      throw new ApplicationError("validation", "descriptor selector must have a tagged scalar", { "selectors.expected": ["must be a tagged scalar"] });
    }
    if (!isTaggedScalar(expected)) {
      throw new ApplicationError("validation", "descriptor selector expected value does not match its scalar tag", { "selectors.expected": ["value does not match its scalar tag"] });
    }
    return { path, expected };
  });

  return { name, selectors, timestampSource: validateTimestampSource(input.timestampSource) };
}

/**
 * Normalize a descriptor's default timestamp policy, reusing the same field
 * error keys the transport parser uses so a message lands on the same control
 * whichever layer rejected it.
 */
function validateTimestampSource(source: TimestampSource | undefined | null): TimestampSource {
  if (!source || (source.kind !== "wallClock" && source.kind !== "field")) {
    throw new ApplicationError("validation", "descriptor timestamp source must be wallClock or field", {
      timestampSource: ["must be wallClock or field"],
    });
  }
  if (source.kind === "wallClock") return { kind: "wallClock" };
  return { ...source, path: normalizeStaticPath(source.path, "timestampSource.path") };
}

/**
 * The four persisted columns for a descriptor's default. Narrower than the
 * shared helper's return type on purpose: a descriptor's source column is NOT
 * NULL, so this is where the "never inherits" guarantee is stated in types
 * rather than asserted at each insert.
 */
function descriptorTimestampColumns(source: TimestampSource) {
  const columns = timestampColumns(source);
  return { ...columns, timestampSource: columns.timestampSource as "wall_clock" | "field" };
}

export function createDescriptor(
  input: CreateDescriptor,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  return createDescriptorUsing(getDb(), input);
}

export async function createDescriptorUsing(
  database: Database,
  input: CreateDescriptor,
  afterCreate?: (tx: DatabaseTransaction, validated: CreateDescriptor, result: DescriptorMutation) => Promise<void>,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  const validated = validateDescriptor(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    const [row] = await tx
      .insert(descriptors)
      .values({
        name: validated.name,
        selectors: validated.selectors,
        ...descriptorTimestampColumns(validated.timestampSource),
      })
      .returning({ descriptorId: descriptors.id, revision: descriptors.revision });
    if (!row) throw new Error("failed to create descriptor");
    await tx.insert(aiRecommendationSettings).values({
      scopeKey: row.descriptorId,
      scopeKind: "descriptor",
      descriptorId: row.descriptorId,
      enabled: false,
    });
    await tx.insert(recommendationJobs).values({
      scopeKey: row.descriptorId,
      descriptorId: row.descriptorId,
      trigger: "descriptor_created",
      triggerKey: `descriptor-created:${row.descriptorId}`,
    });
    await afterCreate?.(tx, validated, row);
    return row;
  });
}

export function editDescriptor(
  descriptorId: string,
  input: EditDescriptor,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  return editDescriptorUsing(getDb(), descriptorId, input);
}

export async function editDescriptorUsing(
  database: Database,
  descriptorId: string,
  input: EditDescriptor,
  expectedRevision?: number,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  const validated = validateDescriptor(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    // The whole edit — validation, ambiguity check, descriptor update, and every
    // cascaded metric version — is one transaction under the scheduling lock, so
    // it advances the global snapshot exactly once and no concurrent definition
    // edit can slip an inheriting metric in between the check and the cascade.
    await lockSchedulingInvariant(tx);
    const [existing] = await tx
      .select({
        id: descriptors.id,
        revision: descriptors.revision,
        timestampSource: descriptors.timestampSource,
        timestampPath: descriptors.timestampPath,
        timestampEncoding: descriptors.timestampEncoding,
        timestampFailurePolicy: descriptors.timestampFailurePolicy,
      })
      .from(descriptors)
      .where(and(eq(descriptors.id, descriptorId), isNull(descriptors.deletedAt)))
      .for("update");
    if (!existing) throw notFound("descriptor");
    if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
      throw conflict("Descriptor was changed by another request");
    }
    const currentDefault = timestampSourceFromColumns(existing, `descriptor ${descriptorId}`);
    if (currentDefault === null) throw new Error(`descriptor ${descriptorId} has no timestamp default`);

    await assertNoInheritedAmbiguity(tx, descriptorId, validated.timestampSource);

    const [row] = await tx
      .update(descriptors)
      .set({
        name: validated.name,
        selectors: validated.selectors,
        ...descriptorTimestampColumns(validated.timestampSource),
        revision: sql`${descriptors.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(and(
        eq(descriptors.id, descriptorId),
        isNull(descriptors.deletedAt),
        ...(expectedRevision === undefined ? [] : [eq(descriptors.revision, expectedRevision)]),
      ))
      .returning({ descriptorId: descriptors.id, revision: descriptors.revision });
    if (!row) throw conflict("Descriptor was changed by another request");

    // Source/path/encoding decide what a stored point *means*, so an inheriting
    // metric's series identity changed and must continue under a new metric ID.
    // A failure-policy-only change decides what happens to events whose
    // timestamp cannot be read; already-stored points keep their meaning, so it
    // matches the existing non-breaking rule and mints nothing.
    if (!timestampIdentitiesEqual(currentDefault, validated.timestampSource)) {
      await cascadeInheritedVersions(tx, descriptorId);
    }
    return row;
  });
}

/**
 * Reject a default that would leave one inheriting metric attached to two
 * descriptors that disagree.
 *
 * A metric is evaluated once per event, so two conflicting inherited defaults
 * have no correct answer and inventing descriptor precedence would silently
 * pick one. The user is told to set an explicit override first; metrics that
 * already carry one are unaffected and permit any descriptor combination.
 */
async function assertNoInheritedAmbiguity(
  tx: DatabaseTransaction,
  descriptorId: string,
  proposed: TimestampSource,
) {
  const siblings = await tx
    .select({
      timestampSource: descriptors.timestampSource,
      timestampPath: descriptors.timestampPath,
      timestampEncoding: descriptors.timestampEncoding,
      timestampFailurePolicy: descriptors.timestampFailurePolicy,
    })
    .from(metricDefinitionDescriptors)
    .innerJoin(metricDefinitionVersions, and(
      eq(metricDefinitionVersions.definitionId, metricDefinitionDescriptors.definitionId),
      eq(metricDefinitionVersions.isCurrent, true),
      isNull(metricDefinitionVersions.timestampSource),
    ))
    .innerJoin(metricDefinitions, and(
      eq(metricDefinitions.id, metricDefinitionDescriptors.definitionId),
      isNull(metricDefinitions.deletedAt),
    ))
    .innerJoin(descriptors, and(
      eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
      isNull(descriptors.deletedAt),
      ne(descriptors.id, descriptorId),
    ))
    .where(inArray(
      metricDefinitionDescriptors.definitionId,
      tx.select({ id: metricDefinitionDescriptors.definitionId })
        .from(metricDefinitionDescriptors)
        .where(eq(metricDefinitionDescriptors.descriptorId, descriptorId)),
    ));

  for (const sibling of siblings) {
    const other = timestampSourceFromColumns(sibling, "associated descriptor");
    if (!timestampPoliciesEqual(other, proposed)) {
      throw new ApplicationError(
        "validation",
        "descriptor default would make an inheriting metric ambiguous",
        { timestampSource: ["Add a metric timestamp override before giving its descriptors different defaults."] },
      );
    }
  }
}

/**
 * Mint a new current version for every attached definition that inherits from
 * this descriptor.
 *
 * Disabled but non-deleted definitions are included deliberately: skipping them
 * would let a later re-enable resume an identity whose timestamp meaning had
 * silently changed underneath it. The new row copies the extraction, filter,
 * type, granularity, and labels verbatim and keeps the timestamp override null,
 * so it inherits the descriptor's *new* default.
 */
async function cascadeInheritedVersions(tx: DatabaseTransaction, descriptorId: string) {
  const affected = await tx
    .select({
      id: metricDefinitionVersions.id,
      definitionId: metricDefinitionVersions.definitionId,
      version: metricDefinitionVersions.version,
      valueExpression: metricDefinitionVersions.valueExpression,
      filterExpression: metricDefinitionVersions.filterExpression,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      rowSourceKind: metricDefinitionVersions.rowSourceKind,
      rowSourcePath: metricDefinitionVersions.rowSourcePath,
      labels: metricDefinitionVersions.labels,
    })
    .from(metricDefinitionDescriptors)
    .innerJoin(metricDefinitions, and(
      eq(metricDefinitions.id, metricDefinitionDescriptors.definitionId),
      isNull(metricDefinitions.deletedAt),
    ))
    .innerJoin(metricDefinitionVersions, and(
      eq(metricDefinitionVersions.definitionId, metricDefinitionDescriptors.definitionId),
      eq(metricDefinitionVersions.isCurrent, true),
      isNull(metricDefinitionVersions.timestampSource),
    ))
    .where(eq(metricDefinitionDescriptors.descriptorId, descriptorId))
    .for("update", { of: metricDefinitionVersions });

  const now = new Date();
  for (const current of affected) {
    await tx.update(metricDefinitionVersions)
      .set({ isCurrent: false, updatedAt: now })
      .where(eq(metricDefinitionVersions.id, current.id));
    await tx.insert(metricDefinitionVersions).values({
      definitionId: current.definitionId,
      version: current.version + 1,
      valueExpression: current.valueExpression,
      filterExpression: current.filterExpression,
      valueType: current.valueType,
      granularitySeconds: current.granularitySeconds,
      ...rowSourceColumns(rowSourceFromColumns(current, `metric version ${current.id}`)),
      labels: current.labels,
      ...timestampColumns(null),
    });
    await tx.update(metricDefinitions)
      .set({ revision: sql`${metricDefinitions.revision} + 1`, updatedAt: now })
      .where(eq(metricDefinitions.id, current.definitionId));
  }
}

export function setDescriptorEnabled(
  descriptorId: string,
  enabled: boolean,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  return setDescriptorEnabledUsing(getDb(), descriptorId, enabled);
}

/**
 * Reject deactivating a descriptor that is the last active one scheduling an
 * enabled metric. Shared by disable and soft delete so both lifecycle paths
 * enforce the identical scheduling invariant inside the same transaction.
 */
async function assertDescriptorCanDeactivate(
  tx: DatabaseTransaction,
  descriptorId: string,
  action: "disable" | "delete",
) {
  const affected = await tx.select({ id: metricDefinitions.id, name: metricDefinitions.name })
    .from(metricDefinitionDescriptors)
    .innerJoin(metricDefinitions, and(
      eq(metricDefinitions.id, metricDefinitionDescriptors.definitionId),
      eq(metricDefinitions.enabled, true),
      isNull(metricDefinitions.deletedAt),
    ))
    .where(eq(metricDefinitionDescriptors.descriptorId, descriptorId));
  if (!affected.length) return;
  const alternatives = await tx.select({ definitionId: metricDefinitionDescriptors.definitionId })
    .from(metricDefinitionDescriptors)
    .innerJoin(descriptors, and(
      eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
      eq(descriptors.enabled, true),
      isNull(descriptors.deletedAt),
      ne(descriptors.id, descriptorId),
    ))
    .where(inArray(metricDefinitionDescriptors.definitionId, affected.map((item) => item.id)));
  const scheduled = new Set(alternatives.map((item) => item.definitionId));
  const blocked = affected.filter((item) => !scheduled.has(item.id));
  if (!blocked.length) return;
  throw lifecycleConflict(
    action === "disable"
      ? "Disabling this descriptor would unschedule enabled definitions"
      : "Deleting this descriptor would unschedule enabled metrics",
    { definitions: blocked },
  );
}

export async function setDescriptorEnabledUsing(
  database: Database,
  descriptorId: string,
  enabled: boolean,
  expectedRevision?: number,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    if (!enabled) await assertDescriptorCanDeactivate(tx, descriptorId, "disable");
    const [row] = await tx
      .update(descriptors)
      .set({ enabled, revision: sql`${descriptors.revision} + 1`, updatedAt: new Date() })
      .where(and(
        eq(descriptors.id, descriptorId),
        isNull(descriptors.deletedAt),
        ...(expectedRevision === undefined ? [] : [eq(descriptors.revision, expectedRevision)]),
      ))
      .returning({ descriptorId: descriptors.id, revision: descriptors.revision });
    if (!row) throw expectedRevision === undefined
      ? notFound("descriptor")
      : conflict("Descriptor was changed by another request");
    return row;
  });
}

/**
 * Hide a descriptor from the console and the engine snapshot without touching
 * any dependent row. Associations, AI settings, recommendation jobs,
 * suggestions, retained samples, and historical metric rows are preserved;
 * only an enabled metric losing its last active descriptor blocks the delete.
 */
export async function softDeleteDescriptorUsing(
  database: Database,
  descriptorId: string,
  expectedRevision: number,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    const [existing] = await tx
      .select({ id: descriptors.id, revision: descriptors.revision })
      .from(descriptors)
      .where(and(eq(descriptors.id, descriptorId), isNull(descriptors.deletedAt)))
      .for("update");
    if (!existing) throw notFound("descriptor");
    if (existing.revision !== expectedRevision) {
      throw conflict("Descriptor was changed by another request");
    }
    await assertDescriptorCanDeactivate(tx, descriptorId, "delete");
    const now = new Date();
    const [row] = await tx
      .update(descriptors)
      .set({ enabled: false, deletedAt: now, revision: existing.revision + 1, updatedAt: now })
      .where(and(eq(descriptors.id, descriptorId), eq(descriptors.revision, existing.revision)))
      .returning({ descriptorId: descriptors.id, revision: descriptors.revision });
    if (!row) throw conflict("Descriptor was changed by another request");
    return row;
  });
}

export function assignDefinitionDescriptor(
  definitionId: string,
  descriptorId: string,
): Promise<SnapshotMutationResult<DescriptorAssociationMutation>> {
  return assignDefinitionDescriptorUsing(getDb(), definitionId, descriptorId);
}

export async function assignDefinitionDescriptorUsing(
  database: Database,
  definitionId: string,
  descriptorId: string,
): Promise<SnapshotMutationResult<DescriptorAssociationMutation>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    // Same invariant as a descriptor edit, reached from the other direction: if
    // this definition inherits, the descriptor being attached must agree with
    // the ones already attached. Without this the association would be accepted
    // and the *snapshot build* would then fail, taking down engine sync for
    // every definition rather than rejecting the one bad request.
    await lockSchedulingInvariant(tx);
    await assertAssignmentKeepsTimestampResolvable(tx, definitionId, descriptorId);
    const [row] = await tx
      .insert(metricDefinitionDescriptors)
      .values({ definitionId, descriptorId })
      .returning({
        definitionId: metricDefinitionDescriptors.definitionId,
        descriptorId: metricDefinitionDescriptors.descriptorId,
      });
    if (!row) throw new Error("failed to assign definition to descriptor");
    return row;
  });
}

async function assertAssignmentKeepsTimestampResolvable(
  tx: DatabaseTransaction,
  definitionId: string,
  descriptorId: string,
) {
  const [inheriting] = await tx
    .select({ id: metricDefinitionVersions.id })
    .from(metricDefinitionVersions)
    .where(and(
      eq(metricDefinitionVersions.definitionId, definitionId),
      eq(metricDefinitionVersions.isCurrent, true),
      isNull(metricDefinitionVersions.timestampSource),
    ));
  // An explicit override wins outright, so any descriptor combination is fine.
  if (!inheriting) return;

  const [target] = await tx
    .select({
      timestampSource: descriptors.timestampSource,
      timestampPath: descriptors.timestampPath,
      timestampEncoding: descriptors.timestampEncoding,
      timestampFailurePolicy: descriptors.timestampFailurePolicy,
    })
    .from(descriptors)
    .where(and(eq(descriptors.id, descriptorId), isNull(descriptors.deletedAt)));
  if (!target) throw notFound("descriptor");
  const proposed = timestampSourceFromColumns(target, `descriptor ${descriptorId}`);

  const attached = await tx
    .select({
      id: descriptors.id,
      timestampSource: descriptors.timestampSource,
      timestampPath: descriptors.timestampPath,
      timestampEncoding: descriptors.timestampEncoding,
      timestampFailurePolicy: descriptors.timestampFailurePolicy,
    })
    .from(metricDefinitionDescriptors)
    .innerJoin(descriptors, and(
      eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
      isNull(descriptors.deletedAt),
    ))
    .where(eq(metricDefinitionDescriptors.definitionId, definitionId));

  for (const row of attached) {
    if (!timestampPoliciesEqual(timestampSourceFromColumns(row, `descriptor ${row.id}`), proposed)) {
      throw new ApplicationError(
        "validation",
        "association would make an inheriting metric ambiguous",
        { timestampSource: ["Add a metric timestamp override before scheduling it through descriptors with different defaults."] },
      );
    }
  }
}

export function unassignDefinitionDescriptor(
  definitionId: string,
  descriptorId: string,
): Promise<SnapshotMutationResult<DescriptorAssociationMutation>> {
  return unassignDefinitionDescriptorUsing(getDb(), definitionId, descriptorId);
}

export async function unassignDefinitionDescriptorUsing(
  database: Database,
  definitionId: string,
  descriptorId: string,
): Promise<SnapshotMutationResult<DescriptorAssociationMutation>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    const [definition] = await tx
      .select({ enabled: metricDefinitions.enabled })
      .from(metricDefinitions)
      .where(and(
        eq(metricDefinitions.id, definitionId),
        isNull(metricDefinitions.deletedAt),
      ));
    if (!definition) throw notFound("Metric definition");

    if (definition.enabled) {
      const [alternative] = await tx
        .select({ id: descriptors.id })
        .from(metricDefinitionDescriptors)
        .innerJoin(descriptors, and(
          eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
          eq(descriptors.enabled, true),
          isNull(descriptors.deletedAt),
        ))
        .where(and(
          eq(metricDefinitionDescriptors.definitionId, definitionId),
          ne(metricDefinitionDescriptors.descriptorId, descriptorId),
        ))
        .limit(1);
      if (!alternative) {
        throw lifecycleConflict("Enabled definitions require at least one active descriptor");
      }
    }

    const [row] = await tx
      .delete(metricDefinitionDescriptors)
      .where(
        and(
          eq(metricDefinitionDescriptors.definitionId, definitionId),
          eq(metricDefinitionDescriptors.descriptorId, descriptorId),
        ),
      )
      .returning({
        definitionId: metricDefinitionDescriptors.definitionId,
        descriptorId: metricDefinitionDescriptors.descriptorId,
      });
    if (!row) throw new Error("definition is not assigned to descriptor");
    return row;
  });
}
