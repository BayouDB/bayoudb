import { stringify } from "lossless-json";
import { isExactJsonNumber } from "../json/exact-json";

export type EvaluatedValue = {
  kind: "number" | "string" | "boolean" | "object" | "array" | "null";
  text: string;
  truncated: boolean;
};

/** Display-only preview. Bound traversal before serialization, not just the final text. */
export function evaluatedValue(value: unknown): EvaluatedValue {
  const kind = value == null ? "null" : isExactJsonNumber(value) ? "number"
    : Array.isArray(value) ? "array" : typeof value === "object" ? "object"
    : typeof value as "number" | "string" | "boolean";
  let remaining = 100;
  let truncated = false;
  function bounded(child: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 5) { truncated = true; return "…"; }
    if (isExactJsonNumber(child)) return child;
    if (typeof child === "string" && child.length > 512) {
      truncated = true;
      return `${child.slice(0, 512)}…`;
    }
    if (Array.isArray(child)) {
      const result: unknown[] = [];
      for (const item of child) {
        if (remaining <= 0) { truncated = true; result.push("…"); break; }
        result.push(bounded(item, depth + 1));
      }
      return result;
    }
    if (child && typeof child === "object") {
      const result: Record<string, unknown> = Object.create(null);
      for (const key in child) {
        if (!Object.hasOwn(child, key)) continue;
        if (remaining <= 0) { truncated = true; break; }
        const displayKey = key.length > 512 ? `${key.slice(0, 512)}…` : key;
        if (displayKey !== key) truncated = true;
        result[displayKey] = bounded((child as Record<string, unknown>)[key], depth + 1);
      }
      return result;
    }
    return child ?? null;
  }
  const text = isExactJsonNumber(value) ? value.value : stringify(bounded(value, 0), null, 2) ?? "null";
  return { kind, text: text.length > 4096 ? `${text.slice(0, 4096)}…` : text, truncated: truncated || text.length > 4096 };
}

export function incompatibleValueMessage(actualKind: string, expected: "number" | "string" | "boolean" | "array"): string {
  const hint = actualKind === "array" && expected === "number"
    ? " Use len(...) to count the returned items, or count(array, predicate) to count matches."
    : "";
  const returned = actualKind === "null" ? "null" : `${actualKind === "array" || actualKind === "object" ? "an" : "a"} ${actualKind}`;
  return `The expression returned ${returned}; this ${expected === "boolean" ? "event filter" : expected === "array" ? "array source" : "measurement"} requires ${expected === "boolean" ? "true or false" : expected === "array" ? "an array of objects" : `a ${expected}`}.${hint}`;
}
