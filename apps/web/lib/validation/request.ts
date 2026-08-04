import { validationError } from "../errors/application-error";

export async function parseJsonObject(request: Request): Promise<Record<string, unknown>> {
  const value: unknown = await request.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw validationError({ body: ["must be a JSON object"] });
  }
  return value as Record<string, unknown>;
}

export function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw validationError({ [field]: ["must be a non-empty string"] });
  }
  return value;
}

export function optionalUuid(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw validationError({ [field]: ["must be a UUID"] });
  }
  return value;
}

export function requiredUuid(value: unknown, field: string): string {
  const uuid = optionalUuid(value, field);
  if (uuid === undefined) throw validationError({ [field]: ["must be a UUID"] });
  return uuid;
}

/**
 * A namespace display name as the database will store it. Trimming here rather
 * than rejecting untrimmed input matches how the console submits — the operator
 * typed a name, not whitespace — while the length bound and the `btrim` check
 * constraint stay in agreement.
 */
export function requiredNamespaceName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || [...name].length > 63) {
    throw validationError({ name: ["must be 1 through 63 characters after trimming"] });
  }
  return name;
}

export function requiredRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw validationError({ revision: ["must be a positive integer"] });
  }
  return value as number;
}
