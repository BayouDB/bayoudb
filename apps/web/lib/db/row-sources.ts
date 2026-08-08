import type { RowSource } from "./metadata-types";

/** The two persisted columns that carry one required extraction row source. */
export type RowSourceColumns = {
  rowSourceKind: "event" | "array";
  rowSourcePath: string | null;
};

/** Convert the required domain row source to its database columns. */
export function rowSourceColumns(source: RowSource): RowSourceColumns {
  if (source.kind === "event") {
    return { rowSourceKind: "event", rowSourcePath: null };
  }
  return { rowSourceKind: "array", rowSourcePath: source.path };
}

/**
 * Convert persisted row-source columns back to the required domain union.
 * Database checks should make invalid values unreachable; throwing here keeps a
 * corrupted row from being silently interpreted as event-scoped extraction.
 */
export function rowSourceFromColumns(row: RowSourceColumns, context: string): RowSource {
  if (row.rowSourceKind === "event") {
    if (row.rowSourcePath !== null) {
      throw new Error(`event row source must leave its path null (${context})`);
    }
    return { kind: "event" };
  }
  if (row.rowSourceKind === "array") {
    if (!row.rowSourcePath || !row.rowSourcePath.trim()) {
      throw new Error(`array row source must have a non-empty path (${context})`);
    }
    return { kind: "array", path: row.rowSourcePath };
  }
  throw new Error(`invalid row source kind (${context})`);
}
