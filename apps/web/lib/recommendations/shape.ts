import { createHash } from "node:crypto";

import { isExactJsonNumber } from "./exact-json";

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

export type JsonScalarType = "null" | "boolean" | "number" | "string";
export type ShapeEntry = { path: string; type: JsonScalarType };

function visit(value: unknown, prefix: string, entries: ShapeEntry[]): void {
  if (value === null) {
    if (prefix) entries.push({ path: prefix, type: "null" });
    return;
  }
  if (Array.isArray(value)) return;
  if (isExactJsonNumber(value)) {
    if (prefix) entries.push({ path: prefix, type: "number" });
    return;
  }
  if (typeof value === "object") {
    for (const key of Object.keys(value as Record<string, unknown>).sort(compareUtf8)) {
      if (!key || key.includes(".")) continue;
      visit((value as Record<string, unknown>)[key], prefix ? `${prefix}.${key}` : key, entries);
    }
    return;
  }
  const scalarType = typeof value;
  if (prefix && (scalarType === "string" || scalarType === "boolean" || scalarType === "number")) {
    entries.push({ path: prefix, type: scalarType });
  }
}

export function extractShape(value: unknown): ShapeEntry[] {
  const entries: ShapeEntry[] = [];
  visit(value, "", entries);
  return entries.sort((a, b) => compareUtf8(`${a.path}:${a.type}`, `${b.path}:${b.type}`));
}

export function hashShapeEntries(entries: readonly ShapeEntry[]): string {
  const canonical = [...new Set(entries.map(({ path, type }) => `${path}:${type}`))].sort(compareUtf8);
  const hash = createHash("sha256");
  for (const entry of canonical) {
    const bytes = Buffer.from(entry, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32LE(bytes.length);
    hash.update(length).update(bytes);
  }
  return hash.digest("hex");
}

export function hashSampleShapes(samples: readonly unknown[]): string {
  return hashShapeEntries(samples.flatMap(extractShape));
}
