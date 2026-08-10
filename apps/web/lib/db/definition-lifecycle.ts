import { and, eq, isNull, sql } from "drizzle-orm";

import { conflict, lifecycleConflict, notFound } from "../errors/application-error";
import type { Database } from "./client";
import { assertLiveNamespaceUsing } from "./namespaces";
import { lockNamespaceMutationScopeUsing } from "./catalog-locks";
import { descriptors, metricDefinitionDescriptors, metricDefinitions } from "./schema";
import { lockSchedulingInvariant } from "./scheduling-invariant";
import { withSnapshotMutationUsing, type SnapshotMutationResult } from "./snapshot-transaction";
import type { DefinitionAuthorization } from "./definition-commands";

export async function setDefinitionEnabledUsing(
  database: Database,
  definitionId: string,
  enabled: boolean,
  expectedRevision: number,
  authorize?: DefinitionAuthorization,
): Promise<SnapshotMutationResult<{ definitionId: string; enabled: boolean; revision: number }>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    const [owner] = await tx
      .select({ namespaceId: metricDefinitions.namespaceId })
      .from(metricDefinitions)
      .where(and(eq(metricDefinitions.id, definitionId), isNull(metricDefinitions.deletedAt)))
      .for("update");
    if (!owner) throw notFound("Metric definition");
    await lockNamespaceMutationScopeUsing(tx, {
      namespaceIds: [owner.namespaceId],
      mutation: { kind: "metric", definitionId },
    });
    await assertLiveNamespaceUsing(tx, owner.namespaceId);
    await authorize?.(tx, [owner.namespaceId]);
    if (enabled) {
      const [active] = await tx.select({ id: descriptors.id })
        .from(metricDefinitionDescriptors)
        .innerJoin(descriptors, and(
          eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
          eq(descriptors.enabled, true),
          isNull(descriptors.deletedAt),
        ))
        .where(eq(metricDefinitionDescriptors.definitionId, definitionId))
        .limit(1);
      if (!active) throw lifecycleConflict("Enabled definitions require at least one active descriptor");
    }
    const [row] = await tx.update(metricDefinitions).set({
      enabled,
      revision: sql`${metricDefinitions.revision} + 1`,
      updatedAt: new Date(),
    }).where(and(
      eq(metricDefinitions.id, definitionId),
      eq(metricDefinitions.revision, expectedRevision),
      isNull(metricDefinitions.deletedAt),
    )).returning({ definitionId: metricDefinitions.id, revision: metricDefinitions.revision });
    if (!row) {
      const [existing] = await tx.select({ id: metricDefinitions.id }).from(metricDefinitions)
        .where(and(eq(metricDefinitions.id, definitionId), isNull(metricDefinitions.deletedAt)));
      if (!existing) throw notFound("Metric definition");
      throw conflict("Metric definition was changed by another request");
    }
    return { ...row, enabled };
  });
}
