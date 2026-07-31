import { isExactJsonNumber, parseExactJson } from "../recommendations/exact-json";

/**
 * Flattening a retained payload into typeable paths.
 *
 * This is the model behind the authoring wizard's path type-ahead. It exists
 * because the alternative — a point-and-click JSON tree — is slow for an
 * operator who already knows the field and teaches a new one nothing about the
 * path syntax that ends up in the saved definition (docs/architecture/control-plane.md § Authoring
 * Experience).
 *
 * Paths are the **dotted, root-relative** form the rest of the system uses:
 * `payload.amount`, never `$.payload.amount`. That is the form descriptor
 * selectors and label declarations persist, the form `key_values` keys arrive
 * in from the engine, and a valid Zen expression on its own.
 *
 * Numbers are read through `lossless-json`, so a preview of
 * `9007199254740993` shows that value rather than the `9007199254740992` a
 * JavaScript `number` would round it to. The wizard shows these previews next
 * to fields an operator is about to commit; a silently rounded example is
 * exactly the kind of plausible-looking wrong number this repo takes seriously.
 */

export type PayloadPathKind = "string" | "number" | "boolean" | "null" | "object" | "array";

export type PayloadPath = {
  /** Dotted, root-relative, no `$.` prefix. */
  path: string;
  kind: PayloadPathKind;
  /** Short rendering of the value at this path, exact for numbers. */
  preview: string;
  /** A scalar. Non-leaf paths are objects and arrays, offered but rarely used. */
  leaf: boolean;
  /** Nesting depth, 1 for a top-level field. */
  depth: number;
};

/** Paths below this depth are not offered; a payload that deep needs Zen, not a picker. */
const MAX_DEPTH = 8;
/** Hard cap so one pathological payload cannot make the type-ahead unusable. */
const MAX_PATHS = 2_000;
const PREVIEW_CHARS = 64;

function kindOf(value: unknown): PayloadPathKind {
  if (value === null) return "null";
  if (isExactJsonNumber(value)) return "number";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "object";
  }
}

/** A segment that cannot appear in a dotted static path: `a.b`, `a[0]`, `a*b`, `$a`. */
const UNTYPEABLE_SEGMENT = /[.[\]*$]/;

/** The JSON rendering of a value: quoted strings, exact numbers, `{…}` for containers. */
export function previewOf(value: unknown): string {
  const kind = kindOf(value);
  if (kind === "null") return "null";
  if (kind === "number") return isExactJsonNumber(value) ? value.value : String(value);
  if (kind === "boolean") return String(value);
  if (kind === "string") {
    const text = JSON.stringify(value);
    return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text;
  }
  if (kind === "array") {
    const length = (value as unknown[]).length;
    return `[${length} item${length === 1 ? "" : "s"}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>);
  return `{${keys.length} field${keys.length === 1 ? "" : "s"}}`;
}

export function payloadPaths(json: string): { paths: PayloadPath[]; error: string | null } {
  if (!json.trim()) return { paths: [], error: null };
  let root: unknown;
  try {
    root = parseExactJson(json);
  } catch (error) {
    return { paths: [], error: error instanceof Error ? error.message : "Payload is not valid JSON." };
  }

  const paths: PayloadPath[] = [];
  const walk = (value: unknown, prefix: string, depth: number) => {
    if (paths.length >= MAX_PATHS || depth > MAX_DEPTH) return;
    if (value === null || typeof value !== "object" || isExactJsonNumber(value) || Array.isArray(value)) return;
    for (const [segment, child] of Object.entries(value as Record<string, unknown>)) {
      if (!segment || UNTYPEABLE_SEGMENT.test(segment)) continue;
      if (paths.length >= MAX_PATHS) return;
      const path = prefix ? `${prefix}.${segment}` : segment;
      const kind = kindOf(child);
      paths.push({
        path,
        kind,
        preview: previewOf(child),
        leaf: kind !== "object" && kind !== "array",
        depth,
      });
      walk(child, path, depth + 1);
    }
  };
  walk(root, "", 1);
  return { paths, error: null };
}

export type PathValue = { found: boolean; kind: PayloadPathKind | null; text: string };

/** Read one dotted path out of a payload, keeping numbers exact. */
export function valueAtPath(json: string, path: string): PathValue {
  const trimmed = path.trim();
  if (!json.trim() || !trimmed) return { found: false, kind: null, text: "" };
  let current: unknown;
  try {
    current = parseExactJson(json);
  } catch {
    return { found: false, kind: null, text: "" };
  }
  for (const segment of trimmed.split(".")) {
    if (!segment) return { found: false, kind: null, text: "" };
    if (current === null || typeof current !== "object" || Array.isArray(current) || isExactJsonNumber(current)) {
      return { found: false, kind: null, text: "" };
    }
    if (!Object.hasOwn(current as Record<string, unknown>, segment)) {
      return { found: false, kind: null, text: "" };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, kind: kindOf(current), text: previewOf(current) };
}

/**
 * Rank paths against what the operator has typed so far.
 *
 * Subsequence matching, not prefix matching: `pam` finds `payload.amount`,
 * which is the difference between three keystrokes and eighteen. Ties break
 * toward shallower paths and earlier matches, so the obvious candidate is
 * first and `Enter` is usually correct without looking.
 */
export function rankPaths(paths: readonly PayloadPath[], query: string, limit = 40): PayloadPath[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [...paths].sort((left, right) => left.depth - right.depth || left.path.localeCompare(right.path)).slice(0, limit);
  }
  const scored: Array<{ item: PayloadPath; score: number }> = [];
  for (const item of paths) {
    const score = subsequenceScore(item.path.toLowerCase(), needle);
    if (score === null) continue;
    scored.push({ item, score: score + item.depth * 2 + (item.leaf ? 0 : 6) });
  }
  scored.sort((left, right) => left.score - right.score || left.item.path.length - right.item.path.length);
  return scored.slice(0, limit).map(({ item }) => item);
}

/** Lower is better. `null` when `needle` is not a subsequence of `haystack`. */
function subsequenceScore(haystack: string, needle: string): number | null {
  let index = 0;
  let score = 0;
  let previous = -1;
  for (const character of needle) {
    const found = haystack.indexOf(character, index);
    if (found === -1) return null;
    // Contiguous runs and matches right after a `.` are what a human means.
    if (previous !== -1 && found !== previous + 1) score += 4;
    if (found > 0 && haystack[found - 1] === ".") score -= 2;
    score += found === 0 ? 0 : 1;
    previous = found;
    index = found + 1;
  }
  return score;
}

/** Split a path for highlighted rendering of the matched characters. */
export function highlightPath(path: string, query: string): Array<{ text: string; hit: boolean }> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [{ text: path, hit: false }];
  const parts: Array<{ text: string; hit: boolean }> = [];
  const lower = path.toLowerCase();
  let index = 0;
  let pending = "";
  for (const character of needle) {
    const found = lower.indexOf(character, index);
    if (found === -1) break;
    pending += path.slice(index, found);
    if (pending) parts.push({ text: pending, hit: false });
    pending = "";
    parts.push({ text: path[found]!, hit: true });
    index = found + 1;
  }
  const rest = path.slice(index);
  if (rest) parts.push({ text: rest, hit: false });
  return parts.length ? parts : [{ text: path, hit: false }];
}
