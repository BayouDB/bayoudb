import { createHash, randomBytes } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { getDb, type Database } from "./client";
import { ingestionApiKeys } from "./schema";
import {
  withSnapshotMutationUsing,
  type SnapshotMutationResult,
} from "./snapshot-transaction";

export const INGESTION_API_KEY_PREFIX = "byu_";
export const INGESTION_API_KEY_RANDOM_BYTES = 32;
const DISPLAY_BYTES = 8;

export type CreatedIngestionApiKey = {
  id: string;
  name: string;
  keyPrefix: string;
  /** Returned exactly once. It is never persisted. */
  apiKey: string;
};

export type RevokedIngestionApiKey = {
  id: string;
  revokedAt: Date;
};

export function hashIngestionApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

export async function addIngestionApiKey(
  name: string,
): Promise<SnapshotMutationResult<CreatedIngestionApiKey>> {
  return addIngestionApiKeyUsing(getDb(), name);
}

/** Injectable database/randomness seam for focused transaction tests. */
export async function addIngestionApiKeyUsing(
  database: Database,
  name: string,
  random: (size: number) => Uint8Array = randomBytes,
): Promise<SnapshotMutationResult<CreatedIngestionApiKey>> {
  const normalizedName = name.trim();
  if (!normalizedName) throw new Error("API key name must not be empty");

  const material = Buffer.from(random(INGESTION_API_KEY_RANDOM_BYTES));
  if (material.length !== INGESTION_API_KEY_RANDOM_BYTES) {
    throw new Error(`API key generator must return ${INGESTION_API_KEY_RANDOM_BYTES} bytes`);
  }
  const encoded = material.toString("base64url");
  const apiKey = `${INGESTION_API_KEY_PREFIX}${encoded}`;
  const keyPrefix = `${INGESTION_API_KEY_PREFIX}${encoded.slice(0, DISPLAY_BYTES)}`;
  const sha256 = hashIngestionApiKey(apiKey);

  return withSnapshotMutationUsing(database, async (tx) => {
    const [row] = await tx
      .insert(ingestionApiKeys)
      .values({ name: normalizedName, keyPrefix, sha256 })
      .returning({ id: ingestionApiKeys.id, name: ingestionApiKeys.name });
    if (!row) throw new Error("failed to create ingestion API key");
    return { ...row, keyPrefix, apiKey };
  });
}

export async function revokeIngestionApiKey(
  id: string,
): Promise<SnapshotMutationResult<RevokedIngestionApiKey>> {
  return revokeIngestionApiKeyUsing(getDb(), id);
}

/** Revoking an absent/already-revoked key rolls back and does not bump. */
export async function revokeIngestionApiKeyUsing(
  database: Database,
  id: string,
): Promise<SnapshotMutationResult<RevokedIngestionApiKey>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    const revokedAt = new Date();
    const [row] = await tx
      .update(ingestionApiKeys)
      .set({ revokedAt })
      .where(and(eq(ingestionApiKeys.id, id), isNull(ingestionApiKeys.revokedAt)))
      .returning({ id: ingestionApiKeys.id, revokedAt: ingestionApiKeys.revokedAt });
    if (!row?.revokedAt) throw new Error("ingestion API key is absent or already revoked");
    return { id: row.id, revokedAt: row.revokedAt };
  });
}
