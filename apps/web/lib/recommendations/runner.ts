import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";

import { queryRecommendationCorpus } from "../clickhouse/recommendation-corpus";
import { getDb, type Database } from "../db/client";
import {
  aiRecommendationSettings,
  descriptors,
  recommendationJobs,
  recommendationShapeState,
  recommendationUsageDaily,
  unmatchedSamplingConfig,
} from "../db/schema";
import { generateGroundedProposals } from "./generator";
import { persistSuggestionUsing } from "./persistence";
import type { RecommendationContext, RecommendationProvider } from "./types";
import { OpenRouterRecommendationProvider } from "./openrouter";
import { scheduleRecommendationTriggersUsing } from "./scheduler";

const LEASE_MS = 60_000;
const DEFAULT_DAILY_CALLS = 100;
const DEFAULT_DAILY_BYTES = 25 * 1024 * 1024;

type ClaimedJob = {
  id: string;
  scopeKey: string;
  descriptorId: string | null;
  attempts: number;
  maxAttempts: number;
  shapeHash: string | null;
};

export type CorpusReader = (kind: "descriptor" | "unmatched", sampleScopeId: string, scopeKey: string) => Promise<RecommendationContext>;

function rowsOf<T>(result: unknown): T[] {
  return result as T[];
}

export async function claimRecommendationJobUsing(database: Database, owner: string, now = new Date()): Promise<ClaimedJob | null> {
  return database.transaction(async (tx) => {
    const result = await tx.execute(sql`SELECT id, scope_key AS "scopeKey", descriptor_id AS "descriptorId", attempts, max_attempts AS "maxAttempts", shape_hash AS "shapeHash"
      FROM recommendation_jobs
      WHERE attempts < max_attempts AND (
        (status = 'queued' AND available_at <= ${now.toISOString()}::timestamptz) OR
        (status = 'running' AND lease_expires_at < ${now.toISOString()}::timestamptz)
      )
      ORDER BY available_at, created_at, id
      FOR UPDATE SKIP LOCKED LIMIT 1`);
    const job = rowsOf<ClaimedJob>(result)[0];
    if (!job) return null;
    const leaseExpiresAt = new Date(now.getTime() + LEASE_MS);
    await tx.update(recommendationJobs).set({
      status: "running",
      attempts: sql`${recommendationJobs.attempts} + 1`,
      leaseOwner: owner,
      leaseExpiresAt,
      updatedAt: now,
      lastErrorKind: null,
    }).where(eq(recommendationJobs.id, job.id));
    return { ...job, attempts: job.attempts + 1 };
  });
}

async function reserveBudgetUsing(database: Database, inputBytes: number, now: Date): Promise<boolean> {
  const callLimit = Number(process.env.BAYOU_AI_DAILY_CALL_LIMIT ?? DEFAULT_DAILY_CALLS);
  const byteLimit = Number(process.env.BAYOU_AI_DAILY_INPUT_BYTE_LIMIT ?? DEFAULT_DAILY_BYTES);
  const dayUtc = now.toISOString().slice(0, 10);
  // Commit the reservation before egress. A worker crash may conservatively
  // over-count an attempt, but can never roll back a request that left the
  // process. The short transaction serializes only budget arithmetic, not the
  // provider call itself.
  return database.transaction(async (tx) => {
    await tx.insert(recommendationUsageDaily).values({ dayUtc }).onConflictDoNothing();
    const [row] = await tx.update(recommendationUsageDaily).set({
      calls: sql`${recommendationUsageDaily.calls} + 1`,
      inputBytes: sql`${recommendationUsageDaily.inputBytes} + ${inputBytes}`,
      updatedAt: now,
    }).where(and(
      eq(recommendationUsageDaily.dayUtc, dayUtc),
      sql`${recommendationUsageDaily.calls} < ${callLimit}`,
      sql`${recommendationUsageDaily.inputBytes} + ${inputBytes} <= ${byteLimit}`,
    )).returning({ dayUtc: recommendationUsageDaily.dayUtc });
    return Boolean(row);
  });
}

function sameSelectors(left: unknown, right: unknown): boolean {
  const canonical = (value: unknown) => JSON.stringify(Array.isArray(value) ? [...value].sort((a, b) => Buffer.compare(Buffer.from(JSON.stringify(a), "utf8"), Buffer.from(JSON.stringify(b), "utf8"))) : value);
  return canonical(left) === canonical(right);
}

export async function executeRecommendationScopeUsing(
  database: Database,
  provider: RecommendationProvider,
  corpusReader: CorpusReader,
  scopeKey: string,
  signal: AbortSignal,
  fence: () => Promise<boolean> = async () => true,
): Promise<{ shapeHash?: string; inserted: number }> {
  const [setting] = await database.select().from(aiRecommendationSettings).where(eq(aiRecommendationSettings.scopeKey, scopeKey));
  if (!setting?.enabled) return { inserted: 0 };

  let kind: "descriptor" | "unmatched";
  let sampleScopeId: string;
  if (scopeKey === "unmatched") {
    const [sampling] = await database.select().from(unmatchedSamplingConfig).where(eq(unmatchedSamplingConfig.singleton, true));
    if (!sampling?.enabled) return { inserted: 0 };
    kind = "unmatched";
    sampleScopeId = sampling.sampleScopeId;
  } else {
    const [descriptor] = await database.select({ id: descriptors.id, samplingEnabled: descriptors.samplingEnabled }).from(descriptors)
      .where(and(eq(descriptors.id, scopeKey), isNull(descriptors.deletedAt), eq(descriptors.enabled, true)));
    if (!descriptor?.samplingEnabled) return { inserted: 0 };
    kind = "descriptor";
    sampleScopeId = descriptor.id;
  }

  provider.assertConfigured?.();
  const context = await corpusReader(kind, sampleScopeId, scopeKey);
  if (context.samples.length === 0) return { shapeHash: context.shapeHash, inserted: 0 };
  const inputBytes = context.samples.reduce((sum, sample) => sum + Buffer.byteLength(sample.payloadText), 0);
  const proposalKind = scopeKey === "unmatched" ? "descriptor" : "definition";
  // Hold a shared row lock from the final consent check through request dispatch.
  // A disable either wins first (no egress) or commits after this already-authorized call began.
  const result = await database.transaction(async (tx) => {
    if (!await fence()) throw new Error("recommendation_job_lease_lost");
    const locked = rowsOf<{ enabled: boolean }>(await tx.execute(sql`SELECT enabled FROM ai_recommendation_settings WHERE scope_key = ${scopeKey} FOR SHARE`))[0];
    if (!locked?.enabled) return null;
    if (scopeKey === "unmatched") {
      const sampling = rowsOf<{ enabled: boolean }>(await tx.execute(sql`SELECT enabled FROM unmatched_sampling_config WHERE singleton = true FOR SHARE`))[0];
      if (!sampling?.enabled) return null;
    } else {
      const sampling = rowsOf<{ enabled: boolean }>(await tx.execute(sql`SELECT sampling_enabled AS enabled FROM descriptors WHERE id = ${scopeKey}::uuid AND enabled = true AND deleted_at IS NULL FOR SHARE`))[0];
      if (!sampling?.enabled) return null;
    }
    // Reserve through a separate short transaction while the scope-specific
    // consent locks remain held. This reservation is durable before dispatch,
    // while calls for different scopes can overlap after the singleton budget
    // row update commits.
    if (!await reserveBudgetUsing(database, inputBytes, new Date())) throw new Error("recommendation_budget_exhausted");
    return { outcome: await generateGroundedProposals(provider, proposalKind, context, signal) };
  });
  if (!result) return { shapeHash: context.shapeHash, inserted: 0 };
  if ("error" in result) throw result.error;
  const generated = result.outcome;
  const existingDescriptors = proposalKind === "descriptor"
    ? await database.select({ selectors: descriptors.selectors }).from(descriptors).where(isNull(descriptors.deletedAt))
    : [];
  let inserted = 0;
  for (const proposed of generated.proposals) {
    if (proposed.kind !== proposalKind) continue;
    const grounded = proposed;
    if (grounded.kind === "descriptor" && existingDescriptors.some((row) => sameSelectors(row.selectors, grounded.selectors))) continue;
    const saved = await persistSuggestionUsing(database, {
      scopeKey,
      descriptorId: scopeKey === "unmatched" ? null : scopeKey,
      proposal: grounded,
      evidenceSampleIds: context.samples.map((sample) => sample.sampleId),
      evidenceShapeHash: context.shapeHash,
      provider: generated.provider,
      model: generated.model,
      requestId: generated.requestId,
    });
    if (saved) inserted += 1;
  }
  return { shapeHash: context.shapeHash, inserted };
}

async function complete(database: Database, job: ClaimedJob, owner: string, shapeHash?: string): Promise<void> {
  await database.transaction(async (tx) => {
    const now = new Date();
    const [updated] = await tx.update(recommendationJobs).set({
      status: "succeeded", leaseOwner: null, leaseExpiresAt: null, completedAt: now, updatedAt: now,
    }).where(and(eq(recommendationJobs.id, job.id), eq(recommendationJobs.status, "running"), eq(recommendationJobs.leaseOwner, owner))).returning({ id: recommendationJobs.id });
    if (!updated) throw new Error("recommendation_job_lease_lost");
    if (shapeHash) {
      await tx.insert(recommendationShapeState).values({ scopeKey: job.scopeKey, shapeHash, committedAt: now })
        .onConflictDoUpdate({ target: recommendationShapeState.scopeKey, set: { shapeHash, committedAt: now } });
    }
  });
}

export function recommendationFailureDisposition(error: unknown, attempts: number, maxAttempts: number) {
  const errorKind = error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : "provider_or_worker_failure";
  const retryableProvider = new Set([
    "recommendation_provider_timeout",
    "recommendation_provider_rate_limited",
    "recommendation_provider_unavailable",
  ]).has(errorKind);
  const terminalProvider = new Set([
    "recommendation_provider_failure",
    "recommendation_provider_unconfigured",
    "recommendation_budget_exhausted",
    "recommendation_job_lease_lost",
  ]).has(errorKind);
  // Retryable provider errors get one durable retry. Configuration, budget,
  // permanent provider, and fencing failures cannot improve through queue churn.
  return { errorKind, terminal: terminalProvider || (retryableProvider ? attempts >= 2 : attempts >= maxAttempts) };
}

async function fail(database: Database, job: ClaimedJob, owner: string, error: unknown): Promise<void> {
  const { errorKind, terminal } = recommendationFailureDisposition(error, job.attempts, job.maxAttempts);
  const delaySeconds = Math.min(3600, 2 ** job.attempts * 5);
  const now = new Date();
  await database.update(recommendationJobs).set({
    status: terminal ? "failed" : "queued",
    availableAt: terminal ? now : new Date(now.getTime() + delaySeconds * 1000),
    leaseOwner: null,
    leaseExpiresAt: null,
    lastErrorKind: errorKind,
    completedAt: terminal ? now : null,
    updatedAt: now,
  }).where(and(eq(recommendationJobs.id, job.id), eq(recommendationJobs.leaseOwner, owner)));
}

async function renewLease(database: Database, jobId: string, owner: string): Promise<boolean> {
  const [row] = await database.update(recommendationJobs).set({
    leaseExpiresAt: new Date(Date.now() + LEASE_MS),
    updatedAt: new Date(),
  }).where(and(
    eq(recommendationJobs.id, jobId),
    eq(recommendationJobs.status, "running"),
    eq(recommendationJobs.leaseOwner, owner),
  )).returning({ id: recommendationJobs.id });
  return Boolean(row);
}

export async function runOneRecommendationJobUsing(database: Database, provider: RecommendationProvider, corpusReader: CorpusReader, owner: string): Promise<boolean> {
  const job = await claimRecommendationJobUsing(database, owner);
  if (!job) return false;
  const controller = new AbortController();
  let heartbeat: ReturnType<typeof setInterval> | undefined = setInterval(() => {
    void renewLease(database, job.id, owner).then((owned) => { if (!owned) controller.abort(); });
  }, LEASE_MS / 3);
  try {
    if (job.shapeHash) {
      const [state] = await database.select().from(recommendationShapeState).where(eq(recommendationShapeState.scopeKey, job.scopeKey));
      if (state?.shapeHash === job.shapeHash) {
        await complete(database, job, owner, job.shapeHash);
        return true;
      }
    }
    const outcome = await executeRecommendationScopeUsing(
      database,
      provider,
      corpusReader,
      job.scopeKey,
      controller.signal,
      () => renewLease(database, job.id, owner),
    );
    await complete(database, job, owner, outcome.shapeHash);
  } catch (error) {
    await fail(database, job, owner, error);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
  }
  return true;
}

export async function runFiniteRecommendationSlotsUsing(
  runOne: (owner: string) => Promise<boolean>,
  owner: string,
  slots = 2,
): Promise<void> {
  if (!Number.isInteger(slots) || slots < 1) throw new Error("recommendation_worker_slots_invalid");
  await Promise.all(Array.from({ length: slots }, async (_, index) => {
    while (await runOne(`${owner}:${index}`)) {
      // A slot claims its next durable job only after the previous job settles.
    }
  }));
}

async function runWorkerSlot(database: Database, provider: RecommendationProvider, owner: string): Promise<never> {
  for (;;) {
    const worked = await runOneRecommendationJobUsing(database, provider, queryRecommendationCorpus, owner);
    if (!worked) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export async function runRecommendationWorker(): Promise<never> {
  const database = getDb();
  const provider = new OpenRouterRecommendationProvider();
  const owner = `${process.pid}:${crypto.randomUUID()}`;
  void (async () => {
    for (;;) {
      try {
        await scheduleRecommendationTriggersUsing(database, queryRecommendationCorpus);
      } catch {
        // Storage/provider details are intentionally not logged; durable jobs remain queued.
      }
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    }
  })();
  // The provider contract permits two concurrent calls per worker, never more.
  await Promise.all([
    runWorkerSlot(database, provider, `${owner}:0`),
    runWorkerSlot(database, provider, `${owner}:1`),
  ]);
  throw new Error("recommendation_worker_slots_stopped");
}
