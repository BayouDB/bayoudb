import { and, eq, isNull } from "drizzle-orm";

import { getDb, type Database } from "./client";
import type { DescriptorSelector } from "./metadata-types";
import {
  descriptors,
  metricDefinitionDescriptors,
} from "./schema";
import {
  type SnapshotMutationResult,
  withSnapshotMutationUsing,
} from "./snapshot-transaction";

export type DescriptorMutation = {
  descriptorId: string;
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

function isCanonicalDecimal(value: string): boolean {
  if (!CANONICAL_DECIMAL.test(value)) return false;
  if (value.startsWith("-0") && !/[1-9]/.test(value)) return false;

  const unsigned = value.startsWith("-") ? value.slice(1) : value;
  const [integer, fraction] = unsigned.split(".");
  if (fraction?.endsWith("0") || (fraction?.length ?? 0) > 28) return false;

  return BigInt(`${integer}${fraction ?? ""}`) <= DECIMAL_MAX_MANTISSA;
}

function validateDescriptor(input: CreateDescriptor): CreateDescriptor {
  const name = input.name.trim();
  if (!name) throw new Error("descriptor name must not be empty");
  if (!Array.isArray(input.selectors) || input.selectors.length === 0) {
    throw new Error("descriptor must have at least one selector");
  }

  const selectors = input.selectors.map((selector) => {
    const path = selector.path.trim();
    if (!path) throw new Error("descriptor selector path must not be empty");
    const expected = selector.expected;
    if (!expected || typeof expected !== "object" || !("type" in expected)) {
      throw new Error("descriptor selector must have a tagged scalar");
    }
    if (expected.type === "null") return { path, expected };
    if (expected.type === "string" && typeof expected.value === "string") {
      return { path, expected };
    }
    if (expected.type === "boolean" && typeof expected.value === "boolean") {
      return { path, expected };
    }
    if (
      expected.type === "number" &&
      typeof expected.value === "string" &&
      isCanonicalDecimal(expected.value)
    ) {
      return { path, expected };
    }
    throw new Error("descriptor selector expected value does not match its scalar tag");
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
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  const validated = validateDescriptor(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    const [row] = await tx
      .insert(descriptors)
      .values(validated)
      .returning({ descriptorId: descriptors.id });
    if (!row) throw new Error("failed to create descriptor");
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
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  const validated = validateDescriptor(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    const [row] = await tx
      .update(descriptors)
      .set({ ...validated, updatedAt: new Date() })
      .where(and(eq(descriptors.id, descriptorId), isNull(descriptors.deletedAt)))
      .returning({ descriptorId: descriptors.id });
    if (!row) throw new Error("descriptor not found");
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
): Promise<SnapshotMutationResult<DescriptorMutation>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    const [row] = await tx
      .update(descriptors)
      .set({ enabled, updatedAt: new Date() })
      .where(and(eq(descriptors.id, descriptorId), isNull(descriptors.deletedAt)))
      .returning({ descriptorId: descriptors.id });
    if (!row) throw new Error("descriptor not found");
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
