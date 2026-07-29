"use client";

import { useId, useMemo, useRef, useState } from "react";

import {
  highlightPath,
  rankPaths,
  valueAtPath,
  type PayloadPath,
} from "@/lib/ui/payload-paths";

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
  const readout = useMemo(
    () => (payload && mode === "path" && value.trim() ? valueAtPath(payload, value) : null),
    [mode, payload, value],
  );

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
        aria-expanded={open && matches.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-invalid={invalid || Boolean(error) ? true : undefined}
        aria-activedescendant={open && matches[active] ? `${listId}-${active}` : undefined}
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
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            setOpen(true);
            return;
          }
          if (!open || !matches.length) return;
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
      {readout ? (
        <span className="readout">
          {readout.found ? (
            <>
              <span>{readout.kind}</span>
              <span className="value">{readout.text}</span>
            </>
          ) : (
            <span className="missing">not present in this sample</span>
          )}
        </span>
      ) : null}
      {error ? <small className="error">{error}</small> : hint ? <small className="hint">{hint}</small> : null}
      {open ? (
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
