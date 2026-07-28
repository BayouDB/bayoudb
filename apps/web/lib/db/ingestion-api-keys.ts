import { createHash, randomBytes } from "node:crypto";

import { and, eq, isNull, sql } from "drizzle-orm";

import { ApplicationError, notFound } from "../errors/application-error";

import { getDb, type Database } from "./client";
import { ingestionApiKeys, snapshotState } from "./schema";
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
  alreadyRevoked: boolean;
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
  const normalizedName = typeof name === "string" ? name.trim() : "";
  if (!normalizedName) throw new ApplicationError("validation", "API key name must not be empty", { name: ["must be a non-empty string"] });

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

/** First revocation bumps once; repeats return audit state without another bump. */
export async function revokeIngestionApiKeyUsing(
  database: Database,
  id: string,
): Promise<SnapshotMutationResult<RevokedIngestionApiKey>> {
  return database.transaction(async (tx) => {
    const revokedAt = new Date();
    const [row] = await tx
      .update(ingestionApiKeys)
      .set({ revokedAt })
      .where(and(eq(ingestionApiKeys.id, id), isNull(ingestionApiKeys.revokedAt)))
      .returning({ id: ingestionApiKeys.id, revokedAt: ingestionApiKeys.revokedAt });

    if (row?.revokedAt) {
      const [state] = await tx
        .update(snapshotState)
        .set({ snapshotVersion: sql`${snapshotState.snapshotVersion} + 1` })
        .where(eq(snapshotState.singleton, true))
        .returning({ snapshotVersion: snapshotState.snapshotVersion });
      if (!state) throw new Error("snapshot_state singleton is missing");
      return {
        value: { id: row.id, revokedAt: row.revokedAt, alreadyRevoked: false },
        snapshotVersion: state.snapshotVersion.toString(),
      };
    }

    const [existing] = await tx
      .select({ id: ingestionApiKeys.id, revokedAt: ingestionApiKeys.revokedAt })
      .from(ingestionApiKeys)
      .where(eq(ingestionApiKeys.id, id));
    if (!existing?.revokedAt) throw notFound("Ingestion API key");
    const [state] = await tx
      .select({ snapshotVersion: snapshotState.snapshotVersion })
      .from(snapshotState)
      .where(eq(snapshotState.singleton, true));
    if (!state) throw new Error("snapshot_state singleton is missing");
    return {
      value: { id: existing.id, revokedAt: existing.revokedAt, alreadyRevoked: true },
      snapshotVersion: state.snapshotVersion.toString(),
    };
  });
}
