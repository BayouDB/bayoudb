"use client";

import { Fragment, useMemo } from "react";
import { parse, stringify } from "lossless-json";

export function formatJson(json: string): string | null {
  try {
    return stringify(parse(json), null, 2) ?? json;
  } catch {
    return null;
  }
}

export function highlightJson(json: string) {
  return json.split("\n").map((text, index) => (
    <Fragment key={index}>
      {tokens(text)}
      {"\n"}
    </Fragment>
  ));
}

/**
 * A retained payload, pretty-printed, with the path under authoring highlighted.
 *
 * Printed through `lossless-json` so a 19-digit id or a high-precision decimal
 * is shown as the producer sent it. `JSON.parse`/`JSON.stringify` here would
 * round large numbers and quietly disagree with what the engine extracted.
 *
 * Payloads are unredacted by design — the entire value of a sample is seeing
 * fields nobody has written a rule for yet (docs/architecture/events.md § Retention & Opt-In) — so
 * every caller is behind a sample-read capability.
 */
export function PayloadView({
  json,
  highlight,
  label = "Retained payload",
}: {
  json: string;
  /** Dotted path to highlight, e.g. `payload.amount`. */
  highlight?: string;
  label?: string;
}) {
  const pretty = useMemo(() => json.trim() ? formatJson(json) ?? json : "", [json]);
  const lines = useMemo(() => {
    if (!pretty) return [];
    // Keep the entire payload selectable and searchable without mounting
    // thousands of line, token and gutter nodes for a wide event.
    if (pretty.length > 32_768 || pretty.split("\n", 301).length > 300) return null;
    // Reconstruct each line's dotted path from its indent depth, which is what
    // makes "highlight the line the operator is authoring against" possible
    // without a second parse into a tree of nodes.
    const stack: string[] = [];
    return pretty.split("\n").map((text) => {
      const indent = /^ */.exec(text)?.[0].length ?? 0;
      const depth = Math.floor(indent / 2);
      const key = /^\s*"((?:[^"\\]|\\.)*)"\s*:/.exec(text)?.[1];
      if (key === undefined) return { text, path: null };
      stack.length = depth;
      stack[depth - 1] = key.replace(/\\(.)/g, "$1");
      return { text, path: stack.slice(0, depth).join(".") };
    });
  }, [pretty]);

  if (!lines) return <pre className="break-all rounded-md border bg-surface-inset p-3 font-mono text-xs whitespace-pre-wrap" aria-label={label}>{pretty}</pre>;
  if (!lines.length) return <pre className="rounded-md border bg-surface-inset p-3 font-mono text-xs whitespace-pre-wrap">{"// no payload loaded"}</pre>;

  return (
    <pre className="rounded-md border bg-surface-inset p-3 font-mono text-xs whitespace-pre-wrap" aria-label={label}>
      {lines.map((line, index) => (
        <span className="grid grid-cols-[2ch_minmax(0,1fr)] gap-3" key={index}>
          <span aria-hidden="true" data-line-number className="text-muted-foreground select-none">{index + 1}</span>
          <span className={highlight && line.path === highlight ? "rounded-sm bg-syntax-highlight" : undefined}>
            {tokens(line.text)}
            {"\n"}
          </span>
        </span>
      ))}
    </pre>
  );
}

const TOKEN = /("(?:[^"\\]|\\.)*"\s*:)|("(?:[^"\\]|\\.)*")|(\b(?:true|false|null)\b|-?\d[\d.eE+-]*)/g;

function tokens(text: string) {
  const parts: Array<{ text: string; cls?: string }> = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const at = match.index ?? 0;
    if (at > last) parts.push({ text: text.slice(last, at) });
    parts.push({ text: match[0], cls: match[1] ? "text-syntax-key" : match[2] ? "text-syntax-string" : "text-syntax-literal" });
    last = at + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts.map((part, index) =>
    part.cls ? (
      <span key={index} className={part.cls}>
        {part.text}
      </span>
    ) : (
      part.text
    ),
  );
}
