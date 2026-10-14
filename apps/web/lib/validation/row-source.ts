import type { RowSource } from "../db/metadata-types";
import { validationError } from "../errors/application-error";

export function parseRowSource(value: unknown): RowSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw validationError({ rowSource: ["must be an event or array row source"] });
  }
  const source = value as Record<string, unknown>;
  if (source.kind === "event" && Object.keys(source).every((key) => key === "kind")) return { kind: "event" };
  if (source.kind !== "array" || Object.keys(source).some((key) => key !== "kind" && key !== "expression")) {
    throw validationError({ rowSource: ["use {kind: 'event'} or {kind: 'array', expression}"] });
  }
  if (typeof source.expression !== "string" || !source.expression.trim() || source.expression.length > 4096) {
    throw validationError({ "rowSource.expression": ["must be a non-empty expression of at most 4096 characters"] });
  }
  return { kind: "array", expression: source.expression.trim() };
}
