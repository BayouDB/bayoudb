import "server-only";

import { createHash } from "node:crypto";

import { and, eq, isNull, lt, sql } from "drizzle-orm";

import { getSystemDb, type Database, type DatabaseTransaction } from "../db/client";
import { loginThrottle } from "../db/schema";

export const LOGIN_FAILURES_BEFORE_LOCKOUT = 5;
export const MAX_LOGIN_LOCKOUT_SECONDS = 15 * 60;
const THROTTLE_RETENTION_SECONDS = 24 * 60 * 60;

export type LoginAttemptResult =
  | { outcome: "allowed" }
  | { outcome: "invalid" }
  | { outcome: "limited"; retryAfterSeconds: number };

type LoginThrottleState = {
  failedAttempts: number;
  lockedUntil: Date | null;
};

export function canonicalCredentialEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function credentialDigest(email: string): string {
  return createHash("sha256").update(canonicalCredentialEmail(email)).digest("hex");
}

/** PostgreSQL advisory locks accept signed int64 values; readBigInt64BE preserves that sign. */
export function credentialAdvisoryLockKey(email: string): bigint {
  return createHash("sha256").update(canonicalCredentialEmail(email)).digest().readBigInt64BE(0);
}

function retryAfter(lockedUntil: Date, now: Date): number {
  return Math.max(1, Math.ceil((lockedUntil.getTime() - now.getTime()) / 1000));
}

export function lockoutSeconds(failedAttempts: number): number {
  if (failedAttempts < LOGIN_FAILURES_BEFORE_LOCKOUT) return 0;
  return Math.min(
    MAX_LOGIN_LOCKOUT_SECONDS,
    2 ** Math.min(30, failedAttempts - LOGIN_FAILURES_BEFORE_LOCKOUT),
  );
}

async function readThrottleStateUsing(
  database: DatabaseTransaction,
  email: string,
): Promise<LoginThrottleState> {
  const rows = await database
    .select({ failedAttempts: loginThrottle.failedAttempts, lockedUntil: loginThrottle.lockedUntil })
    .from(loginThrottle)
    .where(eq(loginThrottle.credentialHash, credentialDigest(email)))
    .limit(1);
  return rows[0] ?? { failedAttempts: 0, lockedUntil: null };
}

export async function checkLoginAttemptUsing(
  database: DatabaseTransaction,
  email: string,
  now = new Date(),
): Promise<Extract<LoginAttemptResult, { outcome: "allowed" | "limited" }>> {
  await database
    .delete(loginThrottle)
    .where(and(
      isNull(loginThrottle.lockedUntil),
      lt(loginThrottle.updatedAt, new Date(now.getTime() - THROTTLE_RETENTION_SECONDS * 1000)),
    ));
  const state = await readThrottleStateUsing(database, email);
  if (state.lockedUntil && state.lockedUntil > now) {
    return { outcome: "limited", retryAfterSeconds: retryAfter(state.lockedUntil, now) };
  }
  return { outcome: "allowed" };
}

export async function recordLoginAttemptUsing(
  database: DatabaseTransaction,
  email: string,
  credentialValid: boolean,
  now = new Date(),
): Promise<Extract<LoginAttemptResult, { outcome: "allowed" | "invalid" | "limited" }>> {
  const credentialHash = credentialDigest(email);
  const state = await readThrottleStateUsing(database, email);
  if (state.lockedUntil && state.lockedUntil > now) {
    return { outcome: "limited", retryAfterSeconds: retryAfter(state.lockedUntil, now) };
  }
  if (credentialValid) {
    await database.delete(loginThrottle).where(eq(loginThrottle.credentialHash, credentialHash));
    return { outcome: "allowed" };
  }

  const failedAttempts = state.failedAttempts + 1;
  const seconds = lockoutSeconds(failedAttempts);
  const lockedUntil = seconds > 0 ? new Date(now.getTime() + seconds * 1000) : null;
  await database
    .insert(loginThrottle)
    .values({ credentialHash, failedAttempts, lockedUntil, updatedAt: now })
    .onConflictDoUpdate({
      target: loginThrottle.credentialHash,
      set: { failedAttempts, lockedUntil, updatedAt: now },
    });
  return lockedUntil
    ? { outcome: "limited", retryAfterSeconds: seconds }
    : { outcome: "invalid" };
}

/**
 * Serialize login and password mutations by canonical credential email, not by
 * process or deployment. Every caller sharing this helper gets the same
 * cross-replica PostgreSQL transaction advisory lock.
 */
export async function withCredentialAdvisoryLockUsing<T>(
  database: Database,
  email: string,
  operation: (transaction: DatabaseTransaction) => Promise<T>,
): Promise<T> {
  return database.transaction(async (transaction) => {
    await transaction.execute(sql`SELECT pg_advisory_xact_lock(${credentialAdvisoryLockKey(email)}::bigint)`);
    return operation(transaction);
  });
}

export async function applyLoginAttemptUsing(
  database: Database,
  email: string,
  credentialValid: boolean,
  now = new Date(),
): Promise<LoginAttemptResult> {
  return withCredentialAdvisoryLockUsing(database, email, async (transaction) => {
    const gate = await checkLoginAttemptUsing(transaction, email, now);
    if (gate.outcome === "limited") return gate;
    return recordLoginAttemptUsing(transaction, email, credentialValid, now);
  });
}

export function applyLoginAttempt(email: string, credentialValid: boolean, now?: Date) {
  return applyLoginAttemptUsing(getSystemDb(), email, credentialValid, now);
}
