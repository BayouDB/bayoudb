import "server-only";

import { conflict, type ApplicationError } from "../errors/application-error";

/**
 * The partial unique indexes that decide whether a catalog name is taken, and
 * the message each one owes a caller. The database is authoritative: an
 * application precheck may improve a form's feedback, but only the index can
 * settle two concurrent writers, so every catalog write funnels its failures
 * through here rather than trusting a prior SELECT.
 */
const CONFLICT_BY_CONSTRAINT: Record<string, string> = {
  namespaces_live_name_key: "A namespace with this name already exists",
  metric_definitions_namespace_live_name_key: "A metric with this name already exists in the selected namespace",
  derived_metric_definitions_namespace_live_name_key:
    "A derived metric with this name already exists in the selected namespace",
};

/** PostgreSQL `unique_violation`. */
const UNIQUE_VIOLATION = "23505";

/**
 * The 409 a raw driver error should have been, or `null` when the failure is
 * something else. Anything unrecognized has to keep propagating: a check or
 * foreign-key violation is a bug, and reading it as a duplicate name would hide
 * it behind a message an operator cannot act on.
 */
export function catalogConflictFrom(error: unknown): ApplicationError | null {
  // Drizzle wraps postgres-js errors in `DrizzleQueryError`; the database
  // failure stays on `cause`. Walk the short chain rather than coupling this
  // boundary to one ORM error class, and keep the SQLSTATE/constraint pairing
  // authoritative.
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const violation = current as {
      code?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if (violation.code === UNIQUE_VIOLATION && typeof violation.constraint_name === "string") {
      const message = CONFLICT_BY_CONSTRAINT[violation.constraint_name];
      if (message) return conflict(message);
    }
    current = violation.cause;
  }
  return null;
}

/**
 * Run one catalog write with that translation applied. Wrapping the write rather
 * than pre-checking is deliberate: the index is the only thing that can decide a
 * race, so the losing writer learns it lost from the index itself.
 */
export async function withCatalogConstraints<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    throw catalogConflictFrom(error) ?? error;
  }
}
