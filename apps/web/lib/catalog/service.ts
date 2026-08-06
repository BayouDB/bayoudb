import "server-only";

import { and, eq, isNull } from "drizzle-orm";

import {
  queryCatalog,
  queryCatalogPayload,
  validateCatalogScopeId,
  type CatalogFilter,
  type CatalogPage,
  type CatalogPayload,
} from "../clickhouse/catalog";
import { getDb, type Database } from "../db/client";
import { descriptors, unmatchedSamplingConfig } from "../db/schema";
import { notFound, validationError } from "../errors/application-error";

export type CatalogRequest = {
  limit?: number;
  filters?: CatalogFilter[];
  cursor?: string;
};

export type CatalogPayloadResult =
  | CatalogPayload
  | { oversized: { keyHash: string; encodedBytes: number } };

export type CatalogServicePage = CatalogPage & { nextCursor: string | null };

function decodeCatalogCursor(cursor: string | undefined) {
  if (!cursor) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      typeof value !== "object"
      || value === null
      || typeof (value as { lastSeenAt?: unknown }).lastSeenAt !== "string"
      || typeof (value as { keyHash?: unknown }).keyHash !== "string"
    ) {
      throw new Error("invalid cursor shape");
    }
    return value as { lastSeenAt: string; keyHash: string };
  } catch {
    throw validationError({ cursor: ["must be a cursor returned by discover_events"] });
  }
}

function withCatalogCursor(page: CatalogPage): CatalogServicePage {
  const last = page.entries.at(-1);
  return {
    ...page,
    nextCursor: page.truncated && last
      ? Buffer.from(JSON.stringify({
        lastSeenAt: last.lastSeenAt,
        keyHash: last.keyHash,
      })).toString("base64url")
      : null,
  };
}

async function requireDescriptor(database: Database, rawId: unknown): Promise<string> {
  const id = validateCatalogScopeId(rawId, "id");
  const [descriptor] = await database
    .select({ id: descriptors.id })
    .from(descriptors)
    .where(and(eq(descriptors.id, id), isNull(descriptors.deletedAt)))
    .limit(1);
  if (!descriptor) throw notFound("descriptor");
  return descriptor.id;
}

async function requireUnmatchedScopeId(database: Database): Promise<string> {
  const [config] = await database
    .select({ sampleScopeId: unmatchedSamplingConfig.sampleScopeId })
    .from(unmatchedSamplingConfig)
    .where(eq(unmatchedSamplingConfig.singleton, true));
  if (!config) throw new Error("unmatched_sampling_config singleton is missing");
  return config.sampleScopeId;
}

export async function listDescriptorSamplesUsing(
  database: Database,
  descriptorId: unknown,
  request: CatalogRequest = {},
): Promise<CatalogServicePage> {
  const id = await requireDescriptor(database, descriptorId);
  return withCatalogCursor(await queryCatalog("descriptor", id, {
    ...request,
    after: decodeCatalogCursor(request.cursor),
  }));
}

export function listDescriptorSamples(
  descriptorId: unknown,
  request: CatalogRequest = {},
): Promise<CatalogServicePage> {
  return listDescriptorSamplesUsing(getDb(), descriptorId, request);
}

export async function readDescriptorSampleUsing(
  database: Database,
  descriptorId: unknown,
  keyHash: string,
): Promise<CatalogPayloadResult> {
  const id = await requireDescriptor(database, descriptorId);
  return queryCatalogPayload("descriptor", id, keyHash);
}

export function readDescriptorSample(
  descriptorId: unknown,
  keyHash: string,
): Promise<CatalogPayloadResult> {
  return readDescriptorSampleUsing(getDb(), descriptorId, keyHash);
}

export async function listUnmatchedSamplesUsing(
  database: Database,
  request: CatalogRequest = {},
): Promise<CatalogServicePage> {
  return withCatalogCursor(await queryCatalog(
    "unmatched",
    await requireUnmatchedScopeId(database),
    {
      ...request,
      after: decodeCatalogCursor(request.cursor),
    },
  ));
}

export function listUnmatchedSamples(request: CatalogRequest = {}): Promise<CatalogServicePage> {
  return listUnmatchedSamplesUsing(getDb(), request);
}

export async function readUnmatchedSampleUsing(
  database: Database,
  keyHash: string,
): Promise<CatalogPayloadResult> {
  return queryCatalogPayload("unmatched", await requireUnmatchedScopeId(database), keyHash);
}

export function readUnmatchedSample(keyHash: string): Promise<CatalogPayloadResult> {
  return readUnmatchedSampleUsing(getDb(), keyHash);
}
