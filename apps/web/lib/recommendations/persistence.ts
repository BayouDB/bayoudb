import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";

import { conflict, notFound, validationError } from "../errors/application-error";
import { getDb, type Database, type DatabaseTransaction } from "../db/client";
import { aiRecommendationSettings, descriptors, recommendationJobs, suggestions } from "../db/schema";
import type { DefinitionDescriptor } from "../db/metadata-types";
import { DISCLOSURE_VERSION, PROMPT_VERSION, type RecommendationProposal } from "./types";
import { proposalFingerprint } from "./grounding";

export type SuggestionRecord = typeof suggestions.$inferSelect;

type JobTrigger = "descriptor_created" | "consent_enabled" | "periodic" | "shape_drift";

export async function enqueueRecommendationUsing(
  tx: DatabaseTransaction,
  scopeKey: string,
  descriptorId: string | null,
  trigger: JobTrigger,
  triggerKey: string,
  shapeHash?: string,
): Promise<void> {
  await tx.insert(recommendationJobs).values({
    scopeKey,
    descriptorId,
    trigger,
    triggerKey,
    shapeHash,
  }).onConflictDoNothing({ target: recommendationJobs.triggerKey });
}

export async function setAiConsentUsing(
  database: Database,
  input: { scopeKey: string; enabled: boolean },
): Promise<void> {
  if (typeof input.enabled !== "boolean") throw validationError({ enabled: ["must be a boolean"] });
  if (input.scopeKey !== "unmatched" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.scopeKey)) {
    throw validationError({ scope: ["must be unmatched or a descriptor UUID"] });
  }
  await database.transaction(async (tx) => {
    const descriptorId = input.scopeKey === "unmatched" ? null : input.scopeKey;
    if (descriptorId) {
      const [descriptor] = await tx.select({ id: descriptors.id }).from(descriptors)
        .where(and(eq(descriptors.id, descriptorId), isNull(descriptors.deletedAt)));
      if (!descriptor) throw notFound("descriptor");
    }
    const now = new Date();
    await tx.insert(aiRecommendationSettings).values({
      scopeKey: input.scopeKey,
      scopeKind: descriptorId ? "descriptor" : "unmatched",
      descriptorId,
      enabled: input.enabled,
      disclosureVersion: input.enabled ? DISCLOSURE_VERSION : null,
      consentedAt: input.enabled ? now : null,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: aiRecommendationSettings.scopeKey,
      set: {
        enabled: input.enabled,
        disclosureVersion: input.enabled ? DISCLOSURE_VERSION : null,
        consentedAt: input.enabled ? now : null,
        updatedAt: now,
      },
    });
    if (input.enabled) {
      await enqueueRecommendationUsing(tx, input.scopeKey, descriptorId, "consent_enabled", `consent:${input.scopeKey}:${now.toISOString()}`);
    }
  });
}

export function setAiConsent(input: { scopeKey: string; enabled: boolean }) {
  return setAiConsentUsing(getDb(), input);
}

export async function persistSuggestionUsing(database: Database, input: {
  scopeKey: string;
  descriptorId: string | null;
  proposal: RecommendationProposal;
  evidenceSampleIds: string[];
  evidenceShapeHash: string;
  provider: string;
  model: string;
  requestId?: string;
}): Promise<SuggestionRecord | null> {
  const fingerprint = proposalFingerprint(input.scopeKey, input.proposal);
  const [row] = await database.insert(suggestions).values({
    kind: input.proposal.kind,
    scopeKey: input.scopeKey,
    descriptorId: input.descriptorId,
    proposal: input.proposal,
    evidenceSampleIds: input.evidenceSampleIds,
    evidenceShapeHash: input.evidenceShapeHash,
    fingerprint,
    provider: input.provider,
    model: input.model,
    promptVersion: PROMPT_VERSION,
    providerRequestId: input.requestId,
  }).onConflictDoNothing({
    target: [suggestions.kind, suggestions.scopeKey, suggestions.fingerprint],
  }).returning();
  return row ?? null;
}

export async function transitionSuggestionUsing(
  database: Database,
  id: string,
  target: "accepted" | "dismissed",
): Promise<SuggestionRecord> {
  const now = new Date();
  const [row] = await database.update(suggestions).set({
    status: target,
    acceptedAt: target === "accepted" ? now : null,
    dismissedAt: target === "dismissed" ? now : null,
  }).where(and(eq(suggestions.id, id), eq(suggestions.status, "suggested"))).returning();
  if (row) return row;
  const [existing] = await database.select().from(suggestions).where(eq(suggestions.id, id));
  if (!existing) throw notFound("suggestion");
  throw conflict("Suggestion already has a terminal status");
}

export async function acceptSuggestionForAuthoringUsing(
  tx: DatabaseTransaction,
  id: string,
  savedProposal: RecommendationProposal,
  savedDescriptors: DefinitionDescriptor[] = [],
): Promise<SuggestionRecord> {
  const [existing] = await tx.select().from(suggestions).where(eq(suggestions.id, id)).for("update");
  if (!existing) throw notFound("suggestion");
  if (existing.status !== "suggested") throw conflict("Suggestion already has a terminal status");
  if (existing.kind !== savedProposal.kind) throw conflict("Suggestion does not match the saved authoring kind");
  // The suggestion is verified against the *set* of descriptors the definition
  // was saved against; a per-association index binding narrows which events
  // reach the definition and says nothing about which descriptor the suggestion
  // was drawn from, so the IDs are derived here rather than changing the match.
  const savedDescriptorIds = savedDescriptors.map(({ descriptorId }) => descriptorId);
  if (savedProposal.kind === "definition" && (!existing.descriptorId || !savedDescriptorIds.includes(existing.descriptorId))) {
    throw conflict("Suggestion does not match the saved authoring target");
  }
  if (proposalFingerprint(existing.scopeKey, savedProposal) !== existing.fingerprint) {
    throw conflict("Saved authoring semantics do not match the suggestion proposal");
  }
  const [row] = await tx.update(suggestions).set({ status: "accepted", acceptedAt: new Date(), dismissedAt: null })
    .where(and(eq(suggestions.id, id), eq(suggestions.status, "suggested"))).returning();
  if (!row) throw conflict("Suggestion already has a terminal status");
  return row;
}

export async function listSuggestionsUsing(database: Database, scopeKey?: string): Promise<SuggestionRecord[]> {
  return database.select().from(suggestions)
    .where(scopeKey ? eq(suggestions.scopeKey, scopeKey) : undefined)
    .orderBy(sql`${suggestions.createdAt} DESC`, suggestions.id);
}

/**
 * How many suggestions still need a human decision.
 *
 * Read by the console rail on every navigation, so it counts in Postgres
 * instead of loading every suggestion row to filter in memory.
 */
export async function countPendingSuggestionsUsing(database: Database = getDb()): Promise<number> {
  const [row] = await database
    .select({ pending: sql<number>`count(*)::int` })
    .from(suggestions)
    .where(eq(suggestions.status, "suggested"));
  return row?.pending ?? 0;
}
