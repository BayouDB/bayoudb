"use client";

import { useMemo, useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { Field, FieldDescription, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MAX_DERIVED_FORMULA_NODES } from "@/lib/db/metadata-types";
import type { DerivedDraftInput } from "@/lib/derived/draft";
import {
  DERIVED_TEMPLATES,
  readableCompilation,
  setFormulaText,
  templateFormulaText,
  type DerivedAuthoringState,
  type DerivedTemplateId,
  type FormulaTextCompilation,
  type SourceCatalog,
} from "@/lib/ui/derived-authoring-model";

/**
 * The formula, written as text over the operator's own aliases.
 *
 * Chips were unambiguous and unusable: building `100 * errors / (errors +
 * successes)` took nine button presses in a fixed order with no way to fix the
 * middle. Text is how people write arithmetic, and the aliases are names they
 * chose themselves — so the field completes them rather than asking anyone to
 * memorise an identifier.
 *
 * The invariant that makes this safe is that only the typed AST is transported:
 * this component never sends text anywhere, and the wizard refuses to preview
 * or publish while the visible text does not compile.
 */

/** A parser diagnostic rendered with a caret under the offending span. */
function DiagnosticBlock({ source, start, end, message }: { source: string; start: number; end: number; message: string }) {
  const column = Math.max(0, start);
  const width = Math.max(1, Math.min(end, source.length) - start);
  return (
    <div>
      <span className="text-destructive block text-xs">{message}</span>
      <pre className="text-muted-foreground mt-px font-mono text-xs leading-snug break-all whitespace-pre-wrap" aria-hidden="true">
        <span>{source}</span>
        {"\n"}
        <span className="text-destructive">{" ".repeat(column)}{"^".repeat(width)}</span>
      </pre>
    </div>
  );
}

export function DerivedFormulaEditor({
  value,
  inputs,
  catalog,
  compilation,
  maxNodes,
  onChange,
}: {
  value: string;
  inputs: readonly DerivedDraftInput[];
  catalog: SourceCatalog;
  compilation: FormulaTextCompilation;
  maxNodes: number;
  onChange: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [caret, setCaret] = useState<number>(value.length);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const errorId = "derived-formula-error";
  const parsedId = "derived-formula-parsed";

  /**
   * The identifier the caret currently sits inside or immediately after. Only
   * that fragment is a completion candidate: after an operator or a space there
   * is nothing to complete, and completing the *last* identifier in the string
   * would rewrite text the operator already finished.
   *
   * The caret is state rather than a ref because moving it changes which
   * identifier completes: a ref would leave the candidate frozen at wherever
   * the caret was when the text last changed.
   */
  const fragment = useMemo(() => {
    const position = Math.min(caret, value.length);
    let start = position;
    while (start > 0 && /[A-Za-z0-9_]/.test(value[start - 1]!)) start -= 1;
    let end = position;
    while (end < value.length && /[A-Za-z0-9_]/.test(value[end]!)) end += 1;
    return { text: value.slice(start, end), start, end };
  }, [value, caret]);

  const matches = useMemo(() => {
    const needle = fragment.text.toLowerCase();
    return inputs.filter((input) => !needle || input.alias.toLowerCase().includes(needle));
  }, [inputs, fragment.text]);

  function commit(alias: string) {
    // Trailing text is preserved: completing in the middle of an expression
    // must not truncate everything after the caret.
    onChange(`${value.slice(0, fragment.start)}${alias}${value.slice(fragment.end)}`);
    setCaret(fragment.start + alias.length);
    setOpen(false);
  }

  function insert(text: string, replaceFragment = false) {
    const start = replaceFragment ? fragment.start : Math.min(caret, value.length);
    const end = replaceFragment ? fragment.end : start;
    const next = `${value.slice(0, start)}${text}${value.slice(end)}`;
    const position = start + text.length;
    onChange(next);
    setCaret(position);
    setOpen(false);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(position, position);
    });
  }

  const nodeCount = compilation.ok ? compilation.nodeCount : 0;
  const parsed = readableCompilation(compilation, inputs);
  const covered = compilation.ok ? new Set(compilation.usedSlots) : new Set<number>();

  return (
    <Field className="gap-1" data-invalid={compilation.ok ? undefined : true}>
      <FieldLabel htmlFor="derived-formula" className="text-xs">Formula <span className="text-muted-foreground font-normal">Used for preview and publish</span></FieldLabel>
      <Combobox<DerivedDraftInput>
        items={matches}
        filter={null}
        inputValue={value}
        open={open && matches.length > 0}
        onOpenChange={(next) => { if (!next) setOpen(false); }}
        onInputValueChange={(next, details) => {
          if (details.reason !== "input-change") return;
          onChange(next);
          setOpen(true);
        }}
        onValueChange={(match: DerivedDraftInput | null) => {
          if (match) commit(match.alias);
        }}
        itemToStringLabel={(match: DerivedDraftInput) => match.alias}
        autoHighlight
      >
        <ComboboxInput
          ref={inputRef}
          id="derived-formula"
          aria-label="Formula"
          className="w-full font-mono"
          placeholder="100 * errors / (errors + successes)"
          spellCheck={false}
          showTrigger={false}
          aria-invalid={compilation.ok ? undefined : true}
          aria-describedby={compilation.ok ? parsedId : errorId}
          // `keydown` reports the caret *before* the character is inserted, so
          // it cannot be the only source: `keyup` and `click` supply the
          // settled position after typing, arrowing, and pointer placement.
          onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? value.length)}
          onKeyUp={(event) => {
            const position = event.currentTarget.selectionStart ?? value.length;
            setCaret(position);
            // A popup that remains open after an operator/bracket is modal in
            // Base UI, making the preview controls invisible to assistive tech.
            // There is no identifier fragment to complete there.
            if (!/[A-Za-z0-9_]/.test(event.currentTarget.value[position - 1] ?? "")) setOpen(false);
          }}
          onClick={(event) => setCaret(event.currentTarget.selectionStart ?? value.length)}
          onKeyDown={(event) => {
            setCaret(event.currentTarget.selectionStart ?? value.length);
            if ((event.ctrlKey || event.metaKey) && event.key === " ") {
              event.preventDefault();
              setOpen(true);
              return;
            }
            if (event.key === "Tab" && open && matches.length) {
              event.preventDefault();
              commit(matches[0]!.alias);
            }
          }}
        />
        <ComboboxContent>
          <ComboboxEmpty>No input matches.</ComboboxEmpty>
          <ComboboxList>
            {matches.map((input) => {
              const source = catalog.find((candidate) => candidate.sourceMetricVersionId === input.sourceMetricVersionId);
              return (
                <ComboboxItem key={input.slot} value={input} className="grid gap-0.5 text-xs">
                  <span className="font-mono">{input.alias}</span>
                  <span className="text-muted-foreground">
                    {source ? `${source.definitionName} v${source.version} · ${input.aggregation}` : input.aggregation}
                  </span>
                </ComboboxItem>
              );
            })}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>

      <div className="flex flex-wrap items-center gap-1" aria-label="Formula insertion shortcuts">
        {inputs.map((input) => (
          <Button key={input.slot} type="button" variant="outline" size="xs" className="font-mono" onClick={() => insert(input.alias, Boolean(fragment.text))}>
            {input.alias}
          </Button>
        ))}
        {[
          ["+", " + "],
          ["−", " - "],
          ["×", " * "],
          ["÷", " / "],
          ["(", "("],
          [")", ")"],
        ].map(([label, text]) => (
          <Button key={label} type="button" variant="ghost" size="xs" aria-label={`Insert ${label}`} onClick={() => insert(text)}>{label}</Button>
        ))}
      </div>

      {compilation.ok ? (
        <span id={parsedId} className="text-muted-foreground font-mono text-xs">{parsed}</span>
      ) : (
        <div id={errorId}>
          <DiagnosticBlock source={value} start={compilation.start} end={compilation.end} message={compilation.message} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="text-muted-foreground font-mono tabular-nums">{nodeCount}/{maxNodes}</span>
        {inputs.map((input) => <Badge key={input.slot} variant={covered.has(input.slot) ? "ok" : "warn"}>{input.alias}{covered.has(input.slot) ? "" : " unused"}</Badge>)}
      </div>
      <FieldDescription className="text-xs">
        Write it with your input names, numbers, <code>+ - * /</code>, and brackets. Every input has to appear.
      </FieldDescription>
    </Field>
  );
}

export function DerivedCalculateStep({
  state,
  catalog,
  onChange,
}: {
  state: DerivedAuthoringState;
  catalog: SourceCatalog;
  onChange: (state: DerivedAuthoringState) => void;
}) {
  const [template, setTemplate] = useState<DerivedTemplateId>("error_share");
  const [roleSlots, setRoleSlots] = useState<Record<string, string>>({});
  const [templateOpen, setTemplateOpen] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const definition = DERIVED_TEMPLATES.find(({ id }) => id === template)!;
  const candidate = templateFormulaText(
    state.draft,
    template,
    Object.fromEntries(Object.entries(roleSlots).map(([role, slot]) => [role, Number(slot)])),
  );

  return (
    <div className="grid content-start gap-3">
      <DerivedFormulaEditor
        value={state.formulaText}
        inputs={state.draft.inputs}
        catalog={catalog}
        compilation={state.formulaCompilation}
        maxNodes={MAX_DERIVED_FORMULA_NODES}
        onChange={(text) => onChange(setFormulaText(state, text))}
      />

      {/* Templates are a starting point, not a mode: they write editable text
          and then get out of the way. */}
      <Collapsible open={templateOpen} onOpenChange={setTemplateOpen}>
        <CollapsibleTrigger render={<Button variant="outline" size="xs" type="button" />}>
          Use a template
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="grid gap-2 rounded-lg border p-3">
            <FieldTitle className="text-xs">Start from a template</FieldTitle>
            <FieldDescription className="text-xs">Templates replace the formula; they do not run separately.</FieldDescription>
            <div className="flex flex-wrap items-end gap-2">
              <Field className="gap-1">
                <FieldLabel htmlFor="derived-template" className="text-xs">Template</FieldLabel>
                <Select
                  /* The closed trigger renders the item's `label`, so it has to
                     be the same text the menu row shows. */
                  items={DERIVED_TEMPLATES.map(({ id, label, summary }) => ({ value: id, label: `${label} — ${summary}` }))}
                  value={template}
                  onValueChange={(value) => {
                    if (typeof value !== "string") return;
                    setTemplate(value as DerivedTemplateId);
                    setRoleSlots({});
                  }}
                >
                  <SelectTrigger id="derived-template" size="sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {DERIVED_TEMPLATES.map(({ id, label, summary }) => (
                      <SelectItem key={id} value={id}>{label} — {summary}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              {definition.roles.map((role) => (
                <Field key={role.id} className="gap-1">
                  <FieldLabel htmlFor={`template-${role.id}`} className="text-xs">{role.label}</FieldLabel>
                  <Select
                    items={state.draft.inputs.map((input) => ({ value: String(input.slot), label: input.alias }))}
                    value={roleSlots[role.id] ?? ""}
                    onValueChange={(value) => { if (typeof value === "string") setRoleSlots({ ...roleSlots, [role.id]: value }); }}
                  >
                    <SelectTrigger id={`template-${role.id}`} size="sm"><SelectValue placeholder="Choose an input" /></SelectTrigger>
                    <SelectContent>
                      {state.draft.inputs.map((input) => (
                        <SelectItem key={input.slot} value={String(input.slot)}>{input.alias}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              ))}
              <Button
                size="sm"
                variant="outline"
                type="button"
                disabled={candidate === null}
                onClick={() => {
                  if (candidate === null) return;
                  onChange(setFormulaText(state, candidate));
                  setTemplateOpen(false);
                  setAnnouncement("Template applied. The formula is editable.");
                  requestAnimationFrame(() => document.getElementById("derived-formula")?.focus());
                }}
              >
                {state.formulaText.trim() ? "Replace formula" : `Use ${definition.label}`}
              </Button>
              {state.formulaText.trim() ? <span className="text-muted-foreground text-xs">This replaces the formula currently shown.</span> : null}
            </div>
            {candidate === null ? (
              <FieldDescription className="text-xs">
                {definition.label} needs a different input for each of {definition.roles.map(({ label }) => label).join(" and ")}.
              </FieldDescription>
            ) : (
              <FieldDescription className="text-xs font-mono">{candidate}</FieldDescription>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
      <span aria-live="polite" className="sr-only">{announcement}</span>

      {state.draft.inputs.length === 0 ? (
        <Alert variant="warn">
          <AlertDescription>Pin an input before writing the calculation.</AlertDescription>
        </Alert>
      ) : (
        <section className="grid gap-0.5">
          <FieldTitle className="text-xs">Inputs you can name</FieldTitle>
          <span className="text-muted-foreground font-mono text-xs">
            {state.draft.inputs.map(({ alias }) => alias).join(", ")}
          </span>
        </section>
      )}
    </div>
  );
}
