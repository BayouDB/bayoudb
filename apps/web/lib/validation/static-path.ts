import { validationError } from "../errors/application-error";

/**
 * Validate the control-plane's unrooted dotted path notation. A leading `$.`
 * is accepted for ergonomics and removed before persistence. This mirrors the
 * object-only syntax accepted by bayou-core::StaticPath at the engine seam.
 */
export function normalizeStaticPath(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw validationError({ [field]: ["must be a dotted object path"] });
  }
  const trimmed = value.trim();
  const path = trimmed.startsWith("$.") ? trimmed.slice(2) : trimmed;
  if (
    !path ||
    path.startsWith("$") ||
    path.includes("[") ||
    path.includes("]") ||
    path.includes("*") ||
    path.split(".").some((segment) => segment.length === 0)
  ) {
    throw validationError({
      [field]: ["must use dotted object traversal without arrays, wildcards, or empty segments"],
    });
  }
  return path;
}
