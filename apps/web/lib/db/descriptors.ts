import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import { ApplicationError, conflict, lifecycleConflict, notFound } from "../errors/application-error";
import { normalizeStaticPath } from "../validation/static-path";
import { getDb, type Database, type DatabaseTransaction } from "./client";
import { isKeySelector, type DescriptorSelector, type TaggedScalar } from "./metadata-types";
import {
  aiRecommendationSettings,
  descriptors,
  metricDefinitionDescriptors,
  metricDefinitions,
  recommendationJobs,
} from "./schema";
import { lockSchedulingInvariant } from "./scheduling-invariant";
import {
  type SnapshotMutationResult,
  withSnapshotMutationUsing,
} from "./snapshot-transaction";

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

  return { name, selectors };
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
      .values(validated)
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
    const [row] = await tx
      .update(descriptors)
      .set({ ...validated, revision: sql`${descriptors.revision} + 1`, updatedAt: new Date() })
      .where(and(
        eq(descriptors.id, descriptorId),
        isNull(descriptors.deletedAt),
        ...(expectedRevision === undefined ? [] : [eq(descriptors.revision, expectedRevision)]),
      ))
      .returning({ descriptorId: descriptors.id, revision: descriptors.revision });
    if (!row) {
      if (expectedRevision === undefined) throw notFound("descriptor");
      const [existing] = await tx
        .select({ id: descriptors.id })
        .from(descriptors)
        .where(and(eq(descriptors.id, descriptorId), isNull(descriptors.deletedAt)));
      if (!existing) throw notFound("descriptor");
      throw conflict("Descriptor was changed by another request");
    }
    return row;
  });
}

export function setDescriptorEnabled(
  descriptorId: string,
  enabled: boolean,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  return setDescriptorEnabledUsing(getDb(), descriptorId, enabled);
}

export async function setDescriptorEnabledUsing(
  database: Database,
  descriptorId: string,
  enabled: boolean,
  expectedRevision?: number,
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    if (!enabled) {
      const affected = await tx.select({ id: metricDefinitions.id, name: metricDefinitions.name })
        .from(metricDefinitionDescriptors)
        .innerJoin(metricDefinitions, and(
          eq(metricDefinitions.id, metricDefinitionDescriptors.definitionId),
          eq(metricDefinitions.enabled, true),
          isNull(metricDefinitions.deletedAt),
        ))
        .where(eq(metricDefinitionDescriptors.descriptorId, descriptorId));
      if (affected.length) {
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
        if (blocked.length) {
          throw lifecycleConflict("Disabling this descriptor would unschedule enabled definitions", {
            definitions: blocked,
          });
        }
      }
    }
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
