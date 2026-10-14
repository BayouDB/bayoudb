import type { RowSource } from "./metadata-types";

/** The two persisted columns that carry one required extraction row source. */
export type RowSourceColumns = {
  rowSourceKind: "event" | "array";
  rowSourceExpression: string | null;
};

/** Convert the required domain row source to its database columns. */
export function rowSourceColumns(source: RowSource): RowSourceColumns {
  if (source.kind === "event") {
    return { rowSourceKind: "event", rowSourceExpression: null };
  }
  return { rowSourceKind: "array", rowSourceExpression: source.expression };
}

/**
 * Convert persisted row-source columns back to the required domain union.
 * Database checks should make invalid values unreachable; throwing here keeps a
 * corrupted row from being silently interpreted as event-scoped extraction.
 */
export function rowSourceFromColumns(row: RowSourceColumns, context: string): RowSource {
  if (row.rowSourceKind === "event") {
    if (row.rowSourceExpression !== null) {
      throw new Error(`event row source must leave its expression null (${context})`);
    }
    return { kind: "event" };
  }
  if (row.rowSourceKind === "array") {
    if (!row.rowSourceExpression || !row.rowSourceExpression.trim()) {
      throw new Error(`array row source must have a non-empty expression (${context})`);
    }
    return { kind: "array", expression: row.rowSourceExpression };
  }
  throw new Error(`invalid row source kind (${context})`);
}
