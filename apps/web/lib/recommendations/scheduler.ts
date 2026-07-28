import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";

import type { Database } from "../db/client";
import {
  aiRecommendationSettings,
  descriptors,
  recommendationShapeState,
  unmatchedSamplingConfig,
} from "../db/schema";
import { enqueueRecommendationUsing } from "./persistence";
import type { CorpusReader } from "./runner";

/** Called only by the durable worker. Trigger keys make repeated ticks harmless. */
export async function scheduleRecommendationTriggersUsing(database: Database, corpusReader: CorpusReader, now = new Date()): Promise<void> {
  const hour = now.toISOString().slice(0, 13);
  const due = await database.transaction(async (tx) => {
    const rows = await tx.execute(sql`UPDATE recommendation_schedule
      SET last_periodic_at = ${now.toISOString()}::timestamptz
      WHERE singleton = true
        AND (last_periodic_at IS NULL OR last_periodic_at < date_trunc('hour', ${now.toISOString()}::timestamptz))
      RETURNING singleton`);
    return (rows as unknown[]).length > 0;
  });
  // The schedule row is the cross-replica claim. Non-winners do no corpus I/O.
  if (!due) return;
  const enabled = await database.select().from(aiRecommendationSettings).where(eq(aiRecommendationSettings.enabled, true));
  const [unmatched] = await database.select().from(unmatchedSamplingConfig).where(eq(unmatchedSamplingConfig.singleton, true));
  const descriptorRows = await database.select({ id: descriptors.id, samplingEnabled: descriptors.samplingEnabled })
    .from(descriptors).where(and(eq(descriptors.enabled, true), isNull(descriptors.deletedAt)));
  const descriptorMap = new Map(descriptorRows.map((row) => [row.id, row]));

  for (const setting of enabled) {
    const descriptorId = setting.scopeKey === "unmatched" ? null : setting.scopeKey;
    const sampleScopeId = descriptorId ? descriptorMap.get(descriptorId)?.samplingEnabled ? descriptorId : null : unmatched?.enabled ? unmatched.sampleScopeId : null;
    if (!sampleScopeId) continue;
    await database.transaction(async (tx) => {
      await enqueueRecommendationUsing(tx, setting.scopeKey, descriptorId, "periodic", `periodic:${setting.scopeKey}:${hour}`);
    });
    const context = await corpusReader(descriptorId ? "descriptor" : "unmatched", sampleScopeId, setting.scopeKey);
    if (context.samples.length < 2) continue;
    const [committed] = await database.select().from(recommendationShapeState).where(eq(recommendationShapeState.scopeKey, setting.scopeKey));
    if (committed?.shapeHash !== context.shapeHash) {
      await database.transaction(async (tx) => {
        await enqueueRecommendationUsing(tx, setting.scopeKey, descriptorId, "shape_drift", `shape:${setting.scopeKey}:${context.shapeHash}`, context.shapeHash);
      });
    }
  }
}
