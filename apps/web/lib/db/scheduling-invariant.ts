import { sql } from "drizzle-orm";

import type { DatabaseTransaction } from "./client";

// All mutations that can change whether a definition is scheduled take the
// same transaction-scoped lock. Metadata writes are rare, and serializing this
// small critical section prevents check-then-write races across definitions,
// descriptor lifecycle changes, and association removal.
const SCHEDULING_INVARIANT_LOCK = 0x4261796f;

export async function lockSchedulingInvariant(tx: DatabaseTransaction): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${SCHEDULING_INVARIANT_LOCK})`);
}
