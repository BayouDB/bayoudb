import { parser } from "@gorules/lezer-zen";
import reference from "./reference.generated.json";
import type { PayloadPath } from "../ui/payload-paths";

export const ZEN_REFERENCE_URL =
  "https://docs.gorules.io/learn/zen-language/functions";
export const zenReference = reference.entries;
export type ZenReferenceEntry = (typeof zenReference)[number];

/** Names and optionality come from GoRules' generated signatures. */
export function functionParameters(entry: ZenReferenceEntry) {
  return [...entry.detail.matchAll(/([A-Za-z][\w]*)(\?)?:\s*`/g)].map(
    (match) => ({ name: match[1]!, optional: Boolean(match[2]) }),
  );
}

export function functionSnippet(entry: ZenReferenceEntry): string {
  if (entry.type !== "function" && entry.type !== "method") return entry.label;
  return `${entry.label}(${functionParameters(entry)
    .filter((p) => !p.optional)
    .map((p) => `\${${p.name}}`)
    .join(", ")})`;
}

export function readableSignature(entry: ZenReferenceEntry) {
  return `${entry.methodFor ? "date." : ""}${entry.label}${entry.detail.replaceAll("`", "")}`;
}

/** Complete the token at the cursor, retaining all text after it. */
export function completionSpan(source: string, cursor: number) {
  let from = cursor,
    to = cursor;
  while (from > 0 && /[\w.$#]/.test(source[from - 1]!)) from--;
  while (to < source.length && /[\w.$#]/.test(source[to]!)) to++;
  return { from, to, text: source.slice(from, cursor) };
}

/** Resolve the nearest callback's static array source, never guess computed shapes. */
export function callbackFields(source: string, cursor: number, fields: readonly PayloadPath[]): PayloadPath[] {
  const tree = parser.parse(source);
  function resolve(position: number): readonly PayloadPath[] {
    let node = tree.resolveInner(position, -1);
    while (node.parent) {
      if (node.name === "ArgList") {
        const callee = node.prevSibling;
        const entry = zenReference.find((entry) => !entry.methodFor && entry.label === source.slice(callee?.from ?? 0, callee?.to ?? 0) && entry.detail.includes("Callback<"));
        let argument = 0;
        for (let child = node.firstChild; child && child.from < position; child = child.nextSibling)
          if (child.name === ",") argument++;
        if (entry && argument === 1) {
          const first = node.getChild("Argument");
          if (!first) return [];
          const path = source.slice(first.from, first.to).trim();
          const candidates = path.startsWith("#.") ? resolve(first.from) : fields;
          const relative = path.replace(/^#\./, "");
          if (!/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(relative)) return [];
          return candidates.find((field) => field.path === relative)?.arrayItemFields ?? [];
        }
      }
      node = node.parent;
    }
    return [];
  }
  return resolve(cursor).map((field) => ({ ...field, path: `#.${field.path}` }));
}

export function activeFunction(source: string, cursor: number) {
  const tree = parser.parse(source);
  let node = tree.resolveInner(cursor, -1);
  while (node.parent && node.name !== "ArgList") node = node.parent;
  if (node.name !== "ArgList") return null;
  const callee = node.prevSibling;
  if (!callee) return null;
  const method = node.parent?.name === "MethodExpression";
  const entry = zenReference.find(
    (entry) =>
      entry.label === source.slice(callee.from, callee.to) &&
      Boolean(entry.methodFor) === method,
  );
  if (!entry) return null;
  let argument = 0;
  for (
    let child = node.firstChild;
    child && child.from < cursor;
    child = child.nextSibling
  )
    if (child.name === ",") argument++;
  return { entry, argument };
}

/** Only static variable reads, never strings, method names or callback locals. */
export function expressionReferences(
  source: string,
): { path: string; from: number; to: number }[] {
  const result: { path: string; from: number; to: number }[] = [];
  parser.parse(source).iterate({
    enter(node) {
      if (node.name !== "VariableName") return;
      const current = node.node;
      if (
        current.parent?.name === "CallExpression" &&
        current.parent.firstChild?.from === current.from
      )
        return;
      let end = current.to;
      let container = current;
      while (
        container.parent?.name === "MemberExpression" &&
        container.parent.firstChild?.from === container.from &&
        container.nextSibling?.name === "PropertyAccess"
      ) {
        end = container.nextSibling.to;
        container = container.parent;
      }
      const path = source.slice(current.from, end);
      if (/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(path))
        result.push({ path, from: current.from, to: end });
    },
  });
  return result;
}

export function friendlyZenMessage(message: string, source: string): string {
  if (/Unexpected end/i.test(message))
    return /[+*/%^-]\s*$/.test(source)
      ? `Add a field, number, or expression after “${source.trim().at(-1)}”.`
      : "Finish this expression; check for a missing value or closing bracket.";
  if (/Opcode.*Unsupported type/i.test(message))
    return "This operation received an incompatible value. Check the fields and their types in this example.";
  return message;
}

/** Conservative typo suggestions: never rewrite an expression automatically. */
export function nearestField(
  path: string,
  fields: readonly { path: string; observed?: boolean }[],
): string | null {
  function distance(a: string, b: string) {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++)
        next[j] = Math.min(
          next[j - 1]! + 1,
          row[j]! + 1,
          row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      row = next;
    }
    return row[b.length]!;
  }
  const candidates = fields
    .filter((field) => field.observed !== false && field.path !== path)
    .map((field) => ({
      path: field.path,
      score: distance(path.toLowerCase(), field.path.toLowerCase()),
    }))
    .filter((field) => field.score <= (path.length > 5 ? 2 : 1))
    .sort((a, b) => a.score - b.score);
  return candidates.length && candidates[0]!.score !== candidates[1]?.score
    ? candidates[0]!.path
    : null;
}
