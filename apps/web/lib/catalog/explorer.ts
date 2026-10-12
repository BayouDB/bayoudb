import "server-only";
import { eq, isNull } from "drizzle-orm";
import { hasPermission } from "../auth/authorization";
import type { UserPrincipal } from "../db/access-control";
import { getDb, type Database } from "../db/client";
import { descriptors, unmatchedSamplingConfig } from "../db/schema";
import { notFound } from "../errors/application-error";
import { requireDiscoveryPermission } from "./discovery";
import { parseExplorerRequest, queryCatalogExplorer } from "../clickhouse/catalog-explorer";

export async function exploreCatalogUsing(db: Database, principal: UserPrincipal, input: unknown, query = queryCatalogExplorer) {
  requireDiscoveryPermission(principal);
  const request = parseExplorerRequest(input);
  const [matched, unmatched] = await Promise.all([
    request.scope !== "unmatched" && hasPermission(principal, "descriptor_samples:read")
      ? db.select({ id: descriptors.id, name: descriptors.name }).from(descriptors).where(isNull(descriptors.deletedAt)) : [],
    request.scope !== "descriptor" && hasPermission(principal, "unmatched_samples:read")
      ? db.select({ id: unmatchedSamplingConfig.sampleScopeId }).from(unmatchedSamplingConfig).where(eq(unmatchedSamplingConfig.singleton, true)) : [],
  ]);
  if (request.descriptorId && !matched.some(row => row.id === request.descriptorId)) throw notFound("Descriptor");
  const visible = matched.filter(row => !request.descriptorId || request.descriptorId === row.id);
  return query({ descriptors: visible.map(row => ({ ...row, name: hasPermission(principal, "descriptors:read") ? row.name : "Matched event" })), unmatchedId: unmatched[0]?.id ?? null }, request);
}
export function exploreCatalog(principal: UserPrincipal, input: unknown) { return exploreCatalogUsing(getDb(), principal, input); }
