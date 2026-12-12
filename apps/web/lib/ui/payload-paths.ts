import { isExactJsonNumber, parseExactJson } from "../json/exact-json";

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

export type PayloadPathKind = "string" | "number" | "boolean" | "null" | "object" | "array" | "mixed";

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
  /** Optional expression-completion group. */
  group?: string;
  /** Relative observed item fields for expression callback completion only. */
  arrayItemFields?: PayloadPath[];
};

/** Paths below this depth are not offered; a payload that deep needs Zen, not a picker. */
const MAX_DEPTH = 8;
/** Hard cap so one pathological payload cannot make the type-ahead unusable. */
const MAX_PATHS = 2_000;
/** The evaluator's per-definition/event array bound, shared by local discovery. */
export const MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT = 1_024;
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

// Field browsers page through a single event. Expression completion and array
// discovery retain their smaller budgets because they merge multiple inputs.
export const BROWSE_PATH_LIMIT = 50_000;
export function payloadPaths(json: string, limit = MAX_PATHS): { paths: PayloadPath[]; error: string | null; limited?: boolean } {
  if (!json.trim()) return { paths: [], error: null };
  let root: unknown;
  try {
    root = parseExactJson(json);
  } catch (error) {
    return { paths: [], error: error instanceof Error ? error.message : "Payload is not valid JSON." };
  }

  const paths: PayloadPath[] = [];
  let limited = false;
  const walk = (value: unknown, prefix: string, depth: number) => {
    if (value === null || typeof value !== "object" || isExactJsonNumber(value) || Array.isArray(value)) return;
    if (depth > MAX_DEPTH) { limited = true; return; }
    for (const [segment, child] of Object.entries(value as Record<string, unknown>)) {
      if (!segment || UNTYPEABLE_SEGMENT.test(segment)) continue;
      if (paths.length >= limit) { limited = true; return; }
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
  return { paths, error: null, ...(limited ? { limited: true } : {}) };
}

/** Bounded expression-only discovery; never expose callback paths as static label paths. */
export function expressionPayloadPaths(json: string): PayloadPath[] {
  let root: unknown;
  try { root = parseExactJson(json); } catch { return []; }
  return expressionPathsFromValue(root);
}

export function expressionPathsFromValue(root: unknown): PayloadPath[] {
  let count = 0;
  function collect(roots: unknown[], depth: number): PayloadPath[] {
    const paths = new Map<string, PayloadPath>();
    function walk(value: unknown, prefix: string, level: number) {
      if (level > MAX_DEPTH || count >= MAX_PATHS || !value || typeof value !== "object" || Array.isArray(value) || isExactJsonNumber(value)) return;
      for (const [segment, child] of Object.entries(value)) {
        if (!/^[A-Za-z_][\w]*$/.test(segment)) continue;
        if (count >= MAX_PATHS) return;
        const path = prefix ? `${prefix}.${segment}` : segment;
        const kind = kindOf(child);
        const existing = paths.get(path);
        if (!existing) {
          count++;
          paths.set(path, { path, kind, preview: previewOf(child), leaf: kind !== "array" && kind !== "object", depth: level });
        } else if (existing.kind !== kind) {
          existing.kind = "mixed";
          existing.leaf &&= kind !== "array" && kind !== "object";
        }
        if (Array.isArray(child) && level < MAX_DEPTH) {
          const field = paths.get(path)!;
          // Reuse the union accumulated across heterogeneous parent items.
          const discovered = collect(child.slice(0, MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT), level + 1);
          field.arrayItemFields = mergeExpressionFields(field.arrayItemFields ?? [], discovered);
        } else {
          walk(child, path, level + 1);
        }
      }
    }
    for (const value of roots) walk(value, "", depth);
    return [...paths.values()];
  }
  return collect([root], 1);
}

export function mergeExpressionFields(left: readonly PayloadPath[], right: readonly PayloadPath[]): PayloadPath[] {
  const fields = new Map(left.map((field) => [field.path, field]));
  for (const field of right) {
    const previous = fields.get(field.path);
    fields.set(field.path, previous ? {
      ...field,
      kind: previous.kind === field.kind ? field.kind : "mixed",
      arrayItemFields: previous.arrayItemFields || field.arrayItemFields
        ? mergeExpressionFields(previous.arrayItemFields ?? [], field.arrayItemFields ?? []) : undefined,
    } : field);
  }
  return [...fields.values()];
}

export type PathValue = { found: boolean; kind: PayloadPathKind | null; text: string };

/** Parse once per payload; retain the lookup only in its mounted owner. */
export function createPayloadLookup(json: string): (path: string) => PathValue {
  let root: unknown;
  try {
    root = json.trim() ? parseExactJson(json) : undefined;
  } catch {
    root = undefined;
  }
  return (path) => {
    const trimmed = path.trim();
    if (!trimmed) return { found: false, kind: null, text: "" };
    let current = root;
    for (const segment of trimmed.split(".")) {
      if (!segment || current === null || typeof current !== "object" || Array.isArray(current) || isExactJsonNumber(current)) {
        return { found: false, kind: null, text: "" };
      }
      if (!Object.hasOwn(current as Record<string, unknown>, segment)) {
        return { found: false, kind: null, text: "" };
      }
      current = (current as Record<string, unknown>)[segment];
    }
    return { found: true, kind: kindOf(current), text: previewOf(current) };
  };
}

/** One-off dotted-path read. Interactive callers reuse createPayloadLookup. */
export function valueAtPath(json: string, path: string): PathValue {
  if (!path.trim()) return { found: false, kind: null, text: "" };
  return createPayloadLookup(json)(path);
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
 
/** A path offered while an array row source is active. */
export type RowContextPath = PayloadPath & {
  scope: "event" | "item";
  /** Path without the `event.` or `item.` expression root. */
  relativePath: string;
  /** Number of successful numeric/string values in the sample. */
  sampleCount: number;
  /** Explicit null or absent values for this path. */
  missingCount: number;
  /** Present non-scalar values that cannot produce a metric value. */
  failedCount: number;
  /** Common kind among successful numeric/string values only. */
  successfulKind: "number" | "string" | "mixed" | null;
  /** Source-ordered scalar examples, capped for a compact readout. */
  examples: string[];
};

export type RowContextDiscovery = {
  /** Event-root paths are prefixed for use in `{ event, item }` Zen contexts. */
  eventPaths: RowContextPath[];
  /** The union of paths present on object items, prefixed with `item.`. */
  itemPaths: RowContextPath[];
  /** Event-root array containers, suitable for the row-source picker. */
  arrayPaths: PayloadPath[];
  /** Whether the selected source is missing, invalid, or a real array. */
  sourceState: "unavailable" | "missing" | "non-array" | "array";
  candidates: number;
  itemObjects: number;
  error: string | null;
};

function exactValueAtPath(root: unknown, path: string): unknown {
  const normalized = path.trim().replace(/^\$\./, "");
  if (!normalized || normalized.includes("[") || normalized.includes("]") || normalized.includes("*")) return undefined;
  let current: unknown = root;
  for (const segment of normalized.split(".")) {
    if (!segment || current === null || typeof current !== "object" || Array.isArray(current) || isExactJsonNumber(current)) return undefined;
    if (!Object.hasOwn(current as Record<string, unknown>, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function typeLabel(kind: PayloadPathKind): string {
  if (kind === "number") return "numeric";
  return kind;
}

type SuccessfulItemKind = "number" | "string";

type ItemPathStats = {
  firstDepth: number;
  kinds: Set<PayloadPathKind>;
  successfulKinds: Set<SuccessfulItemKind>;
  examples: string[];
  sampleCount: number;
  failedCount: number;
};

function addExample(examples: string[], value: unknown): void {
  if (examples.length < 3) examples.push(previewOf(value));
}

function collectItemPathStats(
  value: unknown,
  prefix: string,
  depth: number,
  stats: Map<string, ItemPathStats>,
): void {
  if (depth > MAX_DEPTH || value === null || typeof value !== "object" || Array.isArray(value) || isExactJsonNumber(value)) return;
  for (const [segment, child] of Object.entries(value as Record<string, unknown>)) {
    if (!segment || UNTYPEABLE_SEGMENT.test(segment)) continue;
    const path = prefix ? `${prefix}.${segment}` : segment;
    if (!stats.has(path) && stats.size >= MAX_PATHS) return;
    const kind = kindOf(child);
    const current = stats.get(path) ?? {
      firstDepth: depth,
      kinds: new Set<PayloadPathKind>(),
      successfulKinds: new Set<SuccessfulItemKind>(),
      examples: [],
      sampleCount: 0,
      failedCount: 0,
    };
    current.kinds.add(kind);
    if (kind === "number" || kind === "string") {
      current.successfulKinds.add(kind);
      current.sampleCount += 1;
      addExample(current.examples, child);
    } else if (kind !== "null") {
      current.failedCount += 1;
    }
    stats.set(path, current);
    collectItemPathStats(child, path, depth + 1, stats);
  }
}

function eventContextPaths(eventPaths: PayloadPath[]): RowContextPath[] {
  return eventPaths.map((path) => {
    const successfulKind = path.kind === "number" || path.kind === "string" ? path.kind : null;
    return {
      ...path,
      path: `event.${path.path}`,
      relativePath: path.path,
      scope: "event",
      sampleCount: successfulKind ? 1 : 0,
      missingCount: path.kind === "null" ? 1 : 0,
      failedCount: successfulKind || path.kind === "null" ? 0 : 1,
      successfulKind,
      group: "Whole event",
      examples: successfulKind ? [path.preview] : [],
    };
  });
}

function rowContextPathsFromRoot(root: unknown, sourcePath: string, eventPaths: PayloadPath[], arrayPaths: PayloadPath[]): RowContextDiscovery {
  const eventContext = eventContextPaths(eventPaths);
  const unavailable = (sourceState: RowContextDiscovery["sourceState"], candidates = 0): RowContextDiscovery => ({
    eventPaths: eventContext,
    itemPaths: [],
    arrayPaths,
    sourceState,
    candidates,
    itemObjects: 0,
    error: null,
  });
  if (!sourcePath.trim()) return unavailable("unavailable");
  const source = exactValueAtPath(root, sourcePath);
  if (source === undefined || source === null) return unavailable("missing");
  if (!Array.isArray(source)) return unavailable("non-array");
  if (source.length > MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT) return unavailable("array", source.length);

  const stats = new Map<string, ItemPathStats>();
  let itemObjects = 0;
  for (const item of source) {
    if (!item || typeof item !== "object" || Array.isArray(item) || isExactJsonNumber(item)) continue;
    itemObjects += 1;
    collectItemPathStats(item, "", 1, stats);
  }
  const itemPaths: RowContextPath[] = [];
  for (const [relativePath, pathStats] of stats) {
    const successfulKind = pathStats.successfulKinds.size === 1
      ? [...pathStats.successfulKinds][0]!
      : pathStats.successfulKinds.size > 1
        ? "mixed"
        : null;
    const observedKind = successfulKind
      ?? (pathStats.kinds.size === 1 ? [...pathStats.kinds][0]! : "mixed");
    const missingCount = Math.max(0, itemObjects - pathStats.sampleCount - pathStats.failedCount);
    const preview = pathStats.sampleCount > 0
      ? `${pathStats.sampleCount} ${typeLabel(successfulKind ?? "mixed")} value${pathStats.sampleCount === 1 ? "" : "s"} · ${pathStats.examples.join(", ")}`
      : "No successful values";
    itemPaths.push({
      path: `item.${relativePath}`,
      relativePath,
      kind: observedKind,
      preview,
      leaf: !pathStats.kinds.has("object") && !pathStats.kinds.has("array"),
      depth: pathStats.firstDepth,
      group: "Current item",
      scope: "item",
      sampleCount: pathStats.sampleCount,
      missingCount,
      failedCount: pathStats.failedCount,
      successfulKind,
      examples: pathStats.examples,
    });
  }
  return {
    eventPaths: eventContext,
    itemPaths,
    arrayPaths,
    sourceState: "array",
    candidates: source.length,
    itemObjects,
    error: null,
  };
}

/**
 * Discover the expression context for one static array source. Discovery is
 * deliberately based on the union of object-item fields, so a heterogeneous
 * sample never causes a field present only on a later item to disappear.
 */
export function rowContextPaths(json: string, sourcePath: string): RowContextDiscovery {
  if (!json.trim()) {
    return { eventPaths: [], itemPaths: [], arrayPaths: [], sourceState: "unavailable", candidates: 0, itemObjects: 0, error: null };
  }
  let root: unknown;
  try {
    root = parseExactJson(json);
  } catch (error) {
    return {
      eventPaths: [],
      itemPaths: [],
      arrayPaths: [],
      sourceState: "unavailable",
      candidates: 0,
      itemObjects: 0,
      error: error instanceof Error ? error.message : "Payload is not valid JSON.",
    };
  }
  const base = payloadPaths(json);
  return rowContextPathsFromRoot(root, sourcePath, base.paths, base.paths.filter(({ kind }) => kind === "array"));
}

/** Advisory fields from authoritative computed output; never evaluate Zen in the browser. */
export function evaluatedRowContextPaths(eventJson: string, items: unknown[]): RowContextDiscovery {
  const base = payloadPaths(eventJson);
  const row = rowContextPathsFromRoot({ selected: items }, "selected", base.paths, base.paths.filter(({ kind }) => kind === "array"));
  const callbacks = expressionPathsFromValue({ selected: items })[0]?.arrayItemFields ?? [];
  return { ...row, itemPaths: row.itemPaths.map((field) => ({
    ...field, arrayItemFields: callbacks.find((candidate) => candidate.path === field.relativePath)?.arrayItemFields,
  })) };
}

/** Event-root arrays available to a progressive row-source picker. */
export function arraySourcePaths(json: string): { paths: PayloadPath[]; error: string | null } {
  const result = payloadPaths(json);
  return { paths: result.paths.filter(({ kind }) => kind === "array"), error: result.error };
}

/** The compact direct-path readout used by the wizard for item values. */
export function rowPathReadout(path: RowContextPath): string {
  return path.preview;
}
