import "server-only";

import { eq, isNull } from "drizzle-orm";
import { hasPermission, requirePermission } from "../auth/authorization";
import type { UserPrincipal } from "../db/access-control";
import { getDb, type Database } from "../db/client";
import { descriptors, unmatchedSamplingConfig } from "../db/schema";
import { discoverSamplesQuery, parseDiscoveryRequest } from "../clickhouse/sample-discovery";
import { notFound } from "../errors/application-error";

export function requireDiscoveryPermission(principal: UserPrincipal) {
  if (!hasPermission(principal, "unmatched_samples:read")) requirePermission(principal, "descriptor_samples:read");
}

export async function discoverSamplesUsing(database: Database, principal: UserPrincipal, input: unknown, query = discoverSamplesQuery) {
  requireDiscoveryPermission(principal);
  const request = parseDiscoveryRequest(input);
  const [liveDescriptors, unmatched] = await Promise.all([
    hasPermission(principal, "descriptor_samples:read")
      ? database.select({ id: descriptors.id }).from(descriptors).where(isNull(descriptors.deletedAt))
      : Promise.resolve([]),
    hasPermission(principal, "unmatched_samples:read")
      ? database.select({ id: unmatchedSamplingConfig.sampleScopeId }).from(unmatchedSamplingConfig).where(eq(unmatchedSamplingConfig.singleton, true))
      : Promise.resolve([]),
  ]);
  if (request.descriptorId && !liveDescriptors.some(row => row.id === request.descriptorId)) throw notFound("Descriptor");
  return query({ descriptorIds: liveDescriptors.filter(row => !request.descriptorId || row.id === request.descriptorId).map(row => row.id), unmatchedId: request.descriptorId ? null : unmatched[0]?.id ?? null }, request);
}

export function discoverSamples(principal: UserPrincipal, input: unknown) {
  return discoverSamplesUsing(getDb(), principal, input);
}
