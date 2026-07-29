"use client";

import { useId, useMemo, useRef, useState } from "react";

import {
  highlightPath,
  rankPaths,
  valueAtPath,
  type PayloadPath,
} from "@/lib/ui/payload-paths";

import type { ZenDiagnostic } from "./api";

/**
 * Live evaluation of a Zen expression against the selected sample, supplied by
 * the parent through the definitions/evaluate endpoint. Rendered only when
 * the field's content does not resolve as a plain dotted path locally.
 */
export type ExpressionReadout =
  | { state: "value"; kind: string; text: string }
  | { state: "missing" }
  | { state: "error"; message: string }
  | { state: "invalid"; start: number; end: number; message: string };

/** A parser/compiler diagnostic rendered with a caret under the offending span. */
function DiagnosticBlock({ source, start, end, message }: { source: string; start: number; end: number; message: string }) {
  const lineStart = source.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const nextNewline = source.indexOf("\n", start);
  const lineEnd = nextNewline === -1 ? source.length : nextNewline;
  const line = source.slice(lineStart, lineEnd);
  const column = Math.max(0, start - lineStart);
  const width = Math.max(1, Math.min(end, lineEnd) - start);
  return (
    <div className="zen-diagnostic">
      <span className="message">{message}</span>
      <pre className="excerpt" aria-hidden="true">
        <span>{line}</span>
        {"\n"}
        <span className="carets">{" ".repeat(column)}{"^".repeat(width)}</span>
      </pre>
    </div>
  );
}

/**
 * Type-ahead over a real retained payload.
 *
 * This is the component the authoring wizard is built around. The interaction
 * is deliberately keyboard-first: type a few characters of the field you want,
 * the subsequence matcher puts it first, `Enter` or `Tab` takes it. No tree to
 * expand, nothing to hunt for with a pointer.
 *
 * The readout underneath is the part that earns the component. It shows the
 * value the *selected sample* holds at the path as characters arrive, so a typo
 * or a wrong nesting level is visible immediately instead of at preview time —
 * and it shows numbers exactly, so `9007199254740993` is not quietly rounded.
 *
 * `mode="expression"` completes the trailing identifier of a Zen expression
 * rather than the whole value, so `payload.amount / dur…` still completes
 * `dur…` into `payload.duration_ms`.
 *
 * When the content is a Zen expression rather than a plain path, the parent
 * supplies `evaluation` — the expression evaluated against the same sample —
 * so the readout shows the computed value instead of a misleading "not
 * present". Parser diagnostics (`diagnostics`, or an `invalid` evaluation)
 * render with a caret under the offending character span.
 */
export function PathField({
  id,
  label,
  value,
  onChange,
  paths,
  payload,
  placeholder,
  hint,
  error,
  optional = false,
  mode = "path",
  invalid = false,
  evaluation = null,
  diagnostics,
}: {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  paths: readonly PayloadPath[];
  /** The selected sample, used for the live readout. Empty disables it. */
  payload: string;
  placeholder?: string;
  hint?: string;
  error?: string | null;
  optional?: boolean;
  mode?: "path" | "expression";
  invalid?: boolean;
  /** Evaluated expression result for content that is not a plain path. */
  evaluation?: ExpressionReadout | null;
  /** Character-span diagnostics for the expression, rendered with a caret. */
  diagnostics?: readonly ZenDiagnostic[];
}) {
  const generated = useId();
  const inputId = id ?? generated;
  const listId = `${inputId}-suggestions`;
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  // In expression mode only the trailing identifier is a completion candidate.
  const fragment = useMemo(() => {
    if (mode === "path") return value;
    const match = /[A-Za-z_$][\w.$]*$/.exec(value);
    return match ? match[0] : "";
  }, [mode, value]);

  const matches = useMemo(() => rankPaths(paths, fragment, 40), [paths, fragment]);
  // In expression mode an empty trailing fragment means the operator just
  // typed a space or an operator; opening the full path list there bombards
  // every keystroke of hand-written arithmetic. A completely empty field
  // still opens for discovery, and one typed letter brings the list back.
  const suggestible = mode === "path" || fragment.length > 0 || !value.trim();
  // The dropdown and its keyboard handling only exist while suggestions are
  // being offered; a hidden list must never swallow Enter or arrows.
  const expanded = open && suggestible;
  const local = useMemo(
    () => (payload && value.trim() ? valueAtPath(payload, value) : null),
    [payload, value],
  );
  // Locally resolved paths win: their numbers render exactly, without a
  // server round-trip. Anything else defers to the evaluated expression.
  const resolved = local?.found ? null : evaluation;
  const showReadout = Boolean(
    local?.found || (mode === "path" && local) || (resolved && resolved.state !== "invalid"),
  );
  const diagnostic = diagnostics?.[0] ?? (resolved?.state === "invalid" ? resolved : null);

  function commit(path: string) {
    if (mode === "path") {
      onChange(path);
    } else {
      onChange(`${value.slice(0, value.length - fragment.length)}${path}`);
    }
    setOpen(false);
    setActive(0);
    input.current?.focus();
  }

  return (
    <div className="field pathfield">
      <label className="label" htmlFor={inputId}>
        {label}
        {optional ? <span className="optional">optional</span> : null}
      </label>
      <input
        ref={input}
        id={inputId}
        className="input mono"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        role="combobox"
        aria-expanded={expanded && matches.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-invalid={invalid || Boolean(error) ? true : undefined}
        aria-activedescendant={expanded && matches[active] ? `${listId}-${active}` : undefined}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 120)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setOpen(false);
            return;
          }
          if (!expanded && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            setOpen(true);
            return;
          }
          if (!expanded || !matches.length) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setActive((current) => (current + 1) % matches.length);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive((current) => (current - 1 + matches.length) % matches.length);
          } else if (event.key === "Enter" || event.key === "Tab") {
            const chosen = matches[active];
            if (!chosen) return;
            // Enter must complete, never submit the surrounding form.
            event.preventDefault();
            commit(chosen.path);
          }
        }}
      />
      {showReadout ? (
        <span className="readout">
          {local?.found ? (
            <>
              <span>{local.kind}</span>
              <span className="value">{local.text}</span>
            </>
          ) : resolved?.state === "value" ? (
            <>
              <span>{resolved.kind}</span>
              <span className="value">{resolved.text}</span>
            </>
          ) : resolved?.state === "error" ? (
            <span className="missing">{resolved.message}</span>
          ) : (
            <span className="missing">not present in this sample</span>
          )}
        </span>
      ) : null}
      {error ? (
        <small className="error">{error}</small>
      ) : diagnostic ? (
        <DiagnosticBlock source={value} start={diagnostic.start} end={diagnostic.end} message={diagnostic.message} />
      ) : hint ? (
        <small className="hint">{hint}</small>
      ) : null}
      {expanded ? (
        <ul className="suggest" id={listId} role="listbox" aria-label={`${label} paths`}>
          {matches.length === 0 ? (
            <li className="none" role="presentation">
              {paths.length ? "No matching path in this sample." : "Select a sample to complete paths."}
            </li>
          ) : (
            matches.map((match, position) => (
              <li
                key={match.path}
                id={`${listId}-${position}`}
                role="option"
                aria-selected={position === active}
                onMouseEnter={() => setActive(position)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  commit(match.path);
                }}
              >
                <span className="path">
                  {highlightPath(match.path, fragment).map((part, index) =>
                    part.hit ? <b key={index}>{part.text}</b> : <span key={index}>{part.text}</span>,
                  )}
                </span>
                <span className="kind">{match.kind}</span>
                {match.leaf ? <span className="preview">{match.preview}</span> : null}
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}
