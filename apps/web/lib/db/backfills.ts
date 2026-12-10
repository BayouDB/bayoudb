import "server-only";
import { and, eq } from "drizzle-orm";
import { currentTenantId, type Database, type DatabaseTransaction } from "./client";
import { metricBackfills } from "./schema";
import type { DefinitionDraft, DefinitionSaveResult } from "./definition-commands";
import { readTenant } from "../engine/snapshot-store";
import { STORAGE_SCHEMA_VERSION } from "../storage/provision";
import { readStorageView } from "../storage/store";
import { validationError } from "../errors/application-error";

export function backfillHours(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || ![1, 24, 168].includes(value)) {
    throw validationError({ backfillHours: ["must be null, 1, 24, or 168 hours"] });
  }
  return value;
}

export async function queueBackfill(tx: DatabaseTransaction, draft: DefinitionDraft, result: DefinitionSaveResult, hours: number) {
  if (!draft.enabled) throw validationError({ backfillHours: ["backfill requires an enabled new metric"] });
  const tenantId = currentTenantId();
  const snapshot = await readTenant(tx, tenantId);
  snapshot.definitions = snapshot.definitions.filter(row => row.metricId === result.metricId);
  const definition = snapshot.definitions[0];
  const ids = new Set(definition?.descriptors.map(row => row.descriptorId));
  snapshot.descriptors = snapshot.descriptors.filter(row => ids.has(row.descriptorId));
  snapshot.ingestionApiKeys = [];
  delete snapshot.unmatchedSampling;
  if (!definition || snapshot.descriptors.length !== draft.descriptors.length || snapshot.descriptors.some(row => (row.archiveRetentionHours ?? 0) < hours)) {
    throw validationError({ backfillHours: ["every associated descriptor must archive events for at least the requested lookback"] });
  }
  // Only safe connection metadata is copied. Credentials never enter a job.
  const storage = await readStorageView();
  if (!storage || storage.schemaVersion !== STORAGE_SCHEMA_VERSION) throw validationError({ backfillHours: ["configure ClickHouse before requesting a backfill"] });
  const toMs = Date.now();
  await tx.insert(metricBackfills).values({
    tenantId, definitionId: result.definitionId, metricId: result.metricId, namespaceId: draft.namespaceId,
    snapshot, storageConnectionId: storage.id, storageRevision: storage.revision,
    fromMs: toMs - hours * 3_600_000, toMs,
  });
}

export async function backfillStatus(tx: Database | DatabaseTransaction, definitionId: string) {
  const [job] = await tx.select({ id: metricBackfills.id, metricId: metricBackfills.metricId,
    status: metricBackfills.status, startedAt: metricBackfills.startedAt, fromMs: metricBackfills.fromMs, toMs: metricBackfills.toMs,
    scannedEvents: metricBackfills.scannedEvents, committedRows: metricBackfills.committedRows,
    errorCode: metricBackfills.errorCode,
  }).from(metricBackfills).where(and(eq(metricBackfills.definitionId, definitionId), eq(metricBackfills.tenantId, currentTenantId())));
  if (!job) return null;
  const { startedAt, ...status } = job;
  if (status.status === "running" && startedAt && Date.now() - startedAt.getTime() > 16 * 60_000) {
    status.status = "interrupted";
    status.errorCode = "worker_interrupted";
  }
  return status;
}
