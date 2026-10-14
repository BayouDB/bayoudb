"use client";

import { Check, LoaderCircle, X } from "lucide-react";
import { Fragment, useId, useMemo, useState } from "react";

import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
} from "@/components/ui/combobox";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import {
  highlightPath,
  rankPaths,
  createPayloadLookup,
  type PayloadPath,
  type RowContextDiscovery,
} from "@/lib/ui/payload-paths";

import type { ZenDiagnostic } from "./api";

/**
 * Live evaluation of a Zen expression against the selected sample, supplied by
 * the parent through the definitions/evaluate endpoint. Rendered only when
 * the field's content does not resolve as a plain dotted path locally.
 */
export type ExpressionReadout = { stale?: boolean } & (
  | { state: "value"; kind: string; text: string; truncated?: boolean; discovery?: RowContextDiscovery }
  | { state: "values"; kind: "number" | "string" | "mixed" | null; text: string; candidates: number; evaluated: number; missing: number; failed: number }
  | { state: "missing" }
  | { state: "error"; message: string }
  | { state: "invalid"; start: number; end: number; message: string });
export type ExpressionValidationState = "checking" | "valid" | "invalid";

function ExpressionValidationIndicator({ state, subject = "Zen expression" }: { state: ExpressionValidationState | null; subject?: "Path" | "Zen expression" }) {
  if (!state) return null;
  const label = state === "checking"
    ? `${subject} is being checked`
    : state === "valid"
      ? `${subject} is valid`
      : subject === "Path"
        ? "Path is not present in selected sample"
        : "Zen expression is invalid";
  const Icon = state === "checking" ? LoaderCircle : state === "valid" ? Check : X;
  return (
    <span
      aria-label={label}
      className={state === "checking" ? "text-muted-foreground" : state === "valid" ? "text-status-ok" : "text-status-danger"}
      role="status"
      title={label}
    >
      <Icon aria-hidden="true" className={state === "checking" ? "size-3.5 animate-spin" : "size-3.5"} />
    </span>
  );
}

function DiagnosticBlock({ source, start, end, message, id }: { source: string; start: number; end: number; message: string; id?: string }) {
  const lineStart = source.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const nextNewline = source.indexOf("\n", start);
  const lineEnd = nextNewline === -1 ? source.length : nextNewline;
  const line = source.slice(lineStart, lineEnd);
  const column = Math.max(0, start - lineStart);
  const width = Math.max(1, Math.min(end, lineEnd) - start);
  return (
    <div id={id}>
      <span className="text-destructive block text-xs">{message}</span>
      <pre className="text-muted-foreground mt-px whitespace-pre-wrap break-all font-mono text-xs leading-snug" aria-hidden="true">
        <span>{line}</span>
        {"\n"}
        <span className="text-destructive">{" ".repeat(column)}{"^".repeat(width)}</span>
      </pre>
    </div>
  );
}

/**
 * Type-ahead over a real retained payload.
 *
 * Base UI owns combobox focus, virtual focus, keyboard navigation, selection,
 * and dismissal. The console still owns ranking because the domain-specific
 * subsequence matcher knows more about dotted payload paths than a generic
 * string filter can.
 */
export function PathField({
  id,
  label,
  value,
  onChange,
  onSelectPath,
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
  validationState = null,
  onRemove,
  removeLabel,
  onFocus,
}: {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Optional domain-specific conversion when a discovered field is selected. */
  onSelectPath?: (path: string) => void;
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
  /** Current server-side syntax validation; omitted for empty or unavailable expressions. */
  validationState?: ExpressionValidationState | null;
  /** Clears and hides this optional expression. */
  onRemove?: (() => void) | undefined;
  /** Accessible/action text for an optional removal control. */
  removeLabel?: string;
  /** Marks this field as the target for a neighboring payload-field browser. */
  onFocus?: () => void;
}) {
  const generated = useId();
  const inputId = id ?? generated;
  const hintId = `${inputId}-hint`;
  const readoutId = `${inputId}-readout`;
  const errorId = `${inputId}-error`;
  const diagnosticId = `${inputId}-diagnostic`;
  const [open, setOpen] = useState(false);
  // In expression mode only the trailing identifier is a completion candidate.
  const fragment = useMemo(() => {
    if (mode === "path") return value;
    const match = /[A-Za-z_$][\w.$]*$/.exec(value);
    return match ? match[0] : "";
  }, [mode, value]);

  const matches = useMemo(() => rankPaths(paths, fragment, 40), [paths, fragment]);
  const groupedMatches = useMemo(() => {
    const grouped = new Map<string | null, PayloadPath[]>();
    for (const match of matches) {
      const group = match.group ?? null;
      const bucket = grouped.get(group);
      if (bucket) bucket.push(match);
      else grouped.set(group, [match]);
    }
    return [...grouped.entries()].map(([group, groupMatches]) => ({ group, matches: groupMatches }));
  }, [matches]);
  // A completely empty expression opens for discovery. After an operator or a
  // space there is no identifier to complete, so keep the popup quiet.
  const suggestible = mode === "path" || fragment.length > 0 || !value.trim();
  const lookup = useMemo(() => createPayloadLookup(payload), [payload]);
  const local = useMemo(
    () => (payload && value.trim() ? lookup(value) : null),
    [payload, lookup, value],
  );
  // Locally resolved paths win: their numbers render exactly, without a
  // server round-trip. Anything else defers to the evaluated expression.
  const pathValidationState = mode === "path" && value.trim() && payload && local
    ? local.found ? "valid" : "invalid"
    : null;
  const resolved = local?.found ? null : evaluation;
  const showReadout = Boolean(
    local?.found || (mode === "path" && local) || (resolved && resolved.state !== "invalid"),
  );
  const diagnostic = diagnostics?.[0] ?? (resolved?.state === "invalid" ? resolved : null);
  const describedBy = [
    hint ? hintId : null,
    showReadout ? readoutId : null,
    error ? errorId : null,
    diagnostic ? diagnosticId : null,
  ].filter((item): item is string => item !== null).join(" ") || undefined;

  function commit(path: string) {
    if (onSelectPath) {
      onSelectPath(path);
    } else if (mode === "path") {
      onChange(path);
    } else {
      onChange(`${value.slice(0, value.length - fragment.length)}${path}`);
    }
    setOpen(false);
  }
  function renderMatch(match: PayloadPath) {
    return (
      <ComboboxItem key={match.path} value={match} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-0.5 text-xs">
        <span className="overflow-hidden text-ellipsis whitespace-nowrap font-mono">
          {highlightPath(match.path, fragment).map((part, partIndex) =>
            part.hit ? <b className="font-semibold text-primary-text" key={partIndex}>{part.text}</b> : <span key={partIndex}>{part.text}</span>,
          )}
        </span>
        <span className="text-muted-foreground font-mono text-[10px]">{match.kind}</span>
        {match.leaf ? <span className="text-muted-foreground col-span-2 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[10px]">{match.preview}</span> : null}
      </ComboboxItem>
    );
  }

  return (
    <Field data-invalid={invalid || Boolean(error) || undefined} className="min-w-0 gap-1">
      <div className="flex items-center gap-2">
        <FieldLabel htmlFor={inputId} className="text-xs">
          {label}
          {optional ? <span className="text-muted-foreground font-mono text-[10px] tracking-wide uppercase">optional</span> : null}
        </FieldLabel>
        {onRemove ? <Button variant="ghost" size="xs" type="button" onClick={onRemove}>{removeLabel ?? "Remove"}</Button> : null}
      </div>
      <Combobox<PayloadPath>
        items={matches}
        filter={null}
        inputValue={value}
        open={open && suggestible && matches.length > 0}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setOpen(false);
        }}
        onInputValueChange={(nextValue, details) => {
          if (details.reason !== "input-change") return;
          onChange(nextValue);
          setOpen(!paths.some((path) => path.path === nextValue));
        }}
        onValueChange={(match: PayloadPath | null) => {
          if (match) commit(match.path);
        }}
        itemToStringLabel={(match: PayloadPath) => match.path}
        autoHighlight
      >
        <ComboboxInput
          id={inputId}
          className="w-full font-mono"
          placeholder={placeholder}
          spellCheck={false}
          aria-invalid={invalid || Boolean(error) ? true : undefined}
          aria-describedby={describedBy}
          showTrigger={false}
          endAdornment={<ExpressionValidationIndicator state={validationState ?? pathValidationState} subject={mode === "path" ? "Path" : "Zen expression"} />}
          onFocus={onFocus}
          onKeyDown={(event) => {
            if (event.key !== "Tab" || !open || !suggestible || !matches.length) return;
            event.preventDefault();
            commit(matches[0]!.path);
          }}
        />
        <ComboboxContent>
          <ComboboxEmpty>
            {paths.length ? "No matching path in this sample." : "Select a sample to complete paths."}
          </ComboboxEmpty>
          <ComboboxList>
            {groupedMatches.map(({ group, matches: groupMatches }, groupIndex) => group ? (
              <ComboboxGroup key={`${group}-${groupIndex}`}>
                <ComboboxLabel>{group}</ComboboxLabel>
                {groupMatches.map(renderMatch)}
              </ComboboxGroup>
            ) : (
              <Fragment key={`ungrouped-${groupIndex}`}>
                {groupMatches.map(renderMatch)}
              </Fragment>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      {showReadout ? (
        <span id={readoutId} role="status" className="text-muted-foreground flex min-h-4 items-baseline gap-1.5 overflow-hidden font-mono text-xs leading-snug">
          {local?.found ? (
            <>
              <span>{local.kind}</span>
              <span className="overflow-hidden text-ellipsis whitespace-nowrap text-status-ok">{local.text}</span>
            </>
          ) : resolved?.state === "value" ? (
            <>
              <span>{resolved.kind}</span>
              <span className="overflow-hidden text-ellipsis whitespace-nowrap text-status-ok">{resolved.text}</span>
            </>
          ) : resolved?.state === "values" ? (
            <>
              <span>{resolved.kind ?? "no value"}</span>
              <span className="overflow-hidden text-ellipsis whitespace-nowrap text-status-ok">{resolved.text}</span>
            </>
          ) : resolved?.state === "error" ? (
            <span className="text-status-warn">{resolved.message}</span>
          ) : (
            <span className="text-status-warn">not present in this sample</span>
          )}
        </span>
      ) : null}
      {error ? <FieldError id={errorId}>{error}</FieldError> : null}
      {diagnostic ? <DiagnosticBlock id={diagnosticId} source={value} start={diagnostic.start} end={diagnostic.end} message={diagnostic.message} /> : null}
      {hint ? <FieldDescription id={hintId} className="text-xs">{hint}</FieldDescription> : null}
    </Field>
  );
}
