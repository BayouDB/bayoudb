import { and, eq, isNull, sql } from "drizzle-orm";

import { conflict, notFound, validationError } from "../errors/application-error";
import { getDb, type Database } from "./client";
import { descriptors, unmatchedSamplingConfig } from "./schema";
import { withSnapshotMutationUsing, type SnapshotMutationResult } from "./snapshot-transaction";

export type SamplingSettings = { enabled: boolean; ttlHours: number };

function validate(input: SamplingSettings): SamplingSettings {
  if (typeof input.enabled !== "boolean") throw validationError({ enabled: ["must be a boolean"] });
  if (!Number.isInteger(input.ttlHours) || input.ttlHours < 1 || input.ttlHours > 720) {
    throw validationError({ ttlHours: ["must be a whole number from 1 through 720"] });
  }
  return input;
}

export function setDescriptorSamplingUsing(
  database: Database,
  descriptorId: string,
  input: SamplingSettings,
  expectedRevision: number,
): Promise<SnapshotMutationResult<{ descriptorId: string; revision: number; sampling: SamplingSettings }>> {
  const settings = validate(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    const [row] = await tx.update(descriptors).set({
      samplingEnabled: settings.enabled,
      samplingTtlHours: settings.ttlHours,
      revision: sql`${descriptors.revision} + 1`,
      updatedAt: new Date(),
    }).where(and(
      eq(descriptors.id, descriptorId),
      eq(descriptors.revision, expectedRevision),
      isNull(descriptors.deletedAt),
    )).returning({ descriptorId: descriptors.id, revision: descriptors.revision });
    if (!row) {
      const [existing] = await tx.select({ id: descriptors.id }).from(descriptors)
        .where(and(eq(descriptors.id, descriptorId), isNull(descriptors.deletedAt)));
      if (!existing) throw notFound("descriptor");
      throw conflict("Descriptor was changed by another request");
    }
    return { ...row, sampling: settings };
  });
}

export function setUnmatchedSamplingUsing(
  database: Database,
  input: SamplingSettings,
  expectedRevision: number,
): Promise<SnapshotMutationResult<SamplingSettings & { sampleScopeId: string; revision: number }>> {
  const settings = validate(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    const [row] = await tx.update(unmatchedSamplingConfig).set({
      enabled: settings.enabled,
      ttlHours: settings.ttlHours,
      revision: sql`${unmatchedSamplingConfig.revision} + 1`,
    }).where(and(
      eq(unmatchedSamplingConfig.singleton, true),
      eq(unmatchedSamplingConfig.revision, expectedRevision),
    )).returning({
      enabled: unmatchedSamplingConfig.enabled,
      ttlHours: unmatchedSamplingConfig.ttlHours,
      sampleScopeId: unmatchedSamplingConfig.sampleScopeId,
      revision: unmatchedSamplingConfig.revision,
    });
    if (!row) throw conflict("Unmatched sampling settings were changed by another request");
    return row;
  });
}

export function setDescriptorSampling(descriptorId: string, input: SamplingSettings, revision: number) {
  return setDescriptorSamplingUsing(getDb(), descriptorId, input, revision);
}
