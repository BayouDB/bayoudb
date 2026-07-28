import "server-only";

import { eq, sql } from "drizzle-orm";

import { getDb, type Database } from "../db/client";
import { adminLoginThrottle } from "../db/schema";

export const LOGIN_FAILURES_BEFORE_LOCKOUT = 5;
export const MAX_LOGIN_LOCKOUT_SECONDS = 15 * 60;

export type LoginAttemptResult =
  | { outcome: "allowed" }
  | { outcome: "invalid" }
  | { outcome: "limited"; retryAfterSeconds: number };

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

/**
 * Serializes attempts through one Postgres row, so lockout applies across all
 * Next.js replicas rather than resetting in each process.
 */
export async function applyLoginAttemptUsing(
  database: Database,
  credentialValid: boolean,
  now = new Date(),
): Promise<LoginAttemptResult> {
  return database.transaction(async (tx) => {
    const [state] = await tx
      .update(adminLoginThrottle)
      .set({ updatedAt: sql`${adminLoginThrottle.updatedAt}` })
      .where(eq(adminLoginThrottle.singleton, true))
      .returning({
        failedAttempts: adminLoginThrottle.failedAttempts,
        lockedUntil: adminLoginThrottle.lockedUntil,
      });
    if (!state) throw new Error("admin_login_throttle singleton is missing");

    if (state.lockedUntil && state.lockedUntil > now) {
      return { outcome: "limited", retryAfterSeconds: retryAfter(state.lockedUntil, now) };
    }
    if (credentialValid) {
      await tx.update(adminLoginThrottle).set({
        failedAttempts: 0,
        lockedUntil: null,
        updatedAt: now,
      }).where(eq(adminLoginThrottle.singleton, true));
      return { outcome: "allowed" };
    }

    const failedAttempts = state.failedAttempts + 1;
    const seconds = lockoutSeconds(failedAttempts);
    const lockedUntil = seconds > 0 ? new Date(now.getTime() + seconds * 1000) : null;
    await tx.update(adminLoginThrottle).set({
      failedAttempts,
      lockedUntil,
      updatedAt: now,
    }).where(eq(adminLoginThrottle.singleton, true));
    return lockedUntil
      ? { outcome: "limited", retryAfterSeconds: seconds }
      : { outcome: "invalid" };
  });
}

export function applyLoginAttempt(credentialValid: boolean, now?: Date) {
  return applyLoginAttemptUsing(getDb(), credentialValid, now);
}
