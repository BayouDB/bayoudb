"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { Field, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api } from "@/components/console/api";
import { parseOffsetDuration, formatOffset } from "@/lib/query/offset";
import { DERIVED_ALIAS } from "@/lib/derived/draft";
import { MAX_DERIVED_INPUTS, type DerivedAggregation, type DerivedStoredFilter } from "@/lib/db/metadata-types";
import { MAX_LABEL_FILTERS, MAX_FILTER_VALUES } from "@/lib/query/contract";
import type { QueryResponse } from "@/lib/query/types";
import {
  addConfiguredInput,
  applyExactNameAlignment,
  aggregationsFor,
  buildLabelValueDiscoveryQuery,
  chooseDriver,
  defaultAggregationFor,
  formulaTextReferences,
  inputEditorValue,
  labelValuesFromQueryResponse,
  removeInput,
  suggestAlias,
  seedBaseMetricDimensions,
  updateConfiguredInput,
  type DerivedAuthoringState,
  type DerivedInputEditorValue,
  type DerivedSourceVersion,
  type LabelValueDiscoveryRange,
  type SourceCatalog,
} from "@/lib/ui/derived-authoring-model";
import { createClientId } from "@/lib/ui/client-id";

/**
 * Inputs: one transactional dialog and one compact list.
 *
 * The dialog exists because configuring an input is a *decision*, not six
 * independent settings: an aggregate only makes sense against a chosen value
 * type, a percentile level only against a percentile, and a half-answered input
 * left in the draft between keystrokes is a draft the operator has to repair.
 * Cancel therefore mutates nothing and Save applies the whole value at once —
 * which is also why Save *is* the aggregate confirmation and no checkbox
 * repeats the question.
 */

export const AGGREGATION_LABELS: Record<DerivedAggregation, string> = {
  count: "Count",
  min: "Minimum",
  max: "Maximum",
  sum: "Sum",
  avg: "Average",
  first: "First",
  last: "Last",
  variance: "Variance",
  stddev: "Standard deviation",
  approx_distinct: "Distinct values",
  percentile: "Percentile",
};

const FILTER_OPERATOR_LABELS: Record<"in" | "not_in", string> = {
  in: "in",
  not_in: "not in",
};

function sourceLabel(source: DerivedSourceVersion): string {
  return `${source.definitionName} v${source.version}${source.isCurrent ? " (current)" : " (historical)"} · ${source.valueType} · ${source.granularitySeconds}s${source.labels.length ? ` · ${source.labels.join(", ")}` : " · no labels"}`;
}

function discoveryRange(range: LabelValueDiscoveryRange): LabelValueDiscoveryRange {
  const from = new Date(range.fromLocal);
  const to = new Date(range.toLocal);
  if (Number.isFinite(from.getTime()) && Number.isFinite(to.getTime()) && to > from) return range;
  const now = new Date();
  return {
    fromLocal: new Date(now.getTime() - 60 * 60_000).toISOString().slice(0, 16),
    toLocal: now.toISOString().slice(0, 16),
  };
}

function DerivedInputFilterRow({
  index,
  source,
  filter,
  filters,
  valueDiscoveryRange,
  offsetSeconds,
  onChange,
  onRemove,
}: {
  index: number;
  source: DerivedSourceVersion;
  filter: DerivedStoredFilter;
  filters: readonly DerivedStoredFilter[];
  valueDiscoveryRange: LabelValueDiscoveryRange;
  offsetSeconds?: number;
  onChange: (filter: DerivedStoredFilter) => void;
  onRemove: () => void;
}): React.ReactNode {
  const [open, setOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [failure, setFailure] = useState(false);
  const [customValue, setCustomValue] = useState("");
  const key = JSON.stringify({
    version: source.version,
    label: filter.label,
    range: valueDiscoveryRange, offsetSeconds,
    filters: filters.filter((item) => item.label !== filter.label),
  });
  const requestKey = useRef<string | null>(null);

  const loadSuggestions = () => {
    const activeKey = key;
    requestKey.current = activeKey;
    setFailure(false);
    void api<QueryResponse>("/api/query/v1", {
      method: "POST",
      body: JSON.stringify({ ...buildLabelValueDiscoveryQuery(source, filter.label, filters, discoveryRange(valueDiscoveryRange)), offsetSeconds }),
    }).then((response) => {
      if (requestKey.current === activeKey) setSuggestions(labelValuesFromQueryResponse(response, filter.label));
    }).catch(() => {
      if (requestKey.current === activeKey) setFailure(true);
    });
  };

  const addValue = (value: string) => {
    const next = value.trim();
    if (!next || filter.values.includes(next) || filter.values.length >= MAX_FILTER_VALUES) return;
    onChange({ ...filter, values: [...filter.values, next] });
    setCustomValue("");
  };
  const availableLabels = source.labels.filter((label) => label === filter.label || !filters.some((item) => item.label === label));

  const availableSuggestions = suggestions.filter((value) => !filter.values.includes(value));

  return (
    <div className="grid min-w-0 gap-2 rounded-lg border bg-background/30 p-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-muted-foreground text-xs font-medium">Where</span>
        <Select items={availableLabels.map((label) => ({ value: label, label }))} value={filter.label} onValueChange={(label) => {
          if (typeof label === "string" && label !== filter.label) onChange({ label, op: filter.op, values: [] });
        }}>
          <SelectTrigger aria-label={`Filter ${index + 1} label`} size="sm" className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>{availableLabels.map((label) => <SelectItem key={label} value={label}>{label}</SelectItem>)}</SelectContent>
        </Select>
        <Select items={Object.entries(FILTER_OPERATOR_LABELS).map(([value, label]) => ({ value, label }))} value={filter.op} onValueChange={(op) => {
          if (op === "in" || op === "not_in") onChange({ ...filter, op });
        }}>
          <SelectTrigger aria-label={`Filter ${index + 1} operator`} size="sm" className="w-24"><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(FILTER_OPERATOR_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
        </Select>
        <Button className="ml-auto" aria-label={`Remove ${filter.label} filter`} title="Remove condition" variant="ghost" size="icon-xs" type="button" onClick={onRemove}><Trash2 /></Button>
      </div>

      {filter.values.length ? (
        <div className="flex flex-wrap gap-1" aria-label={`Selected values for ${filter.label}`}>
          {filter.values.map((value) => (
            <Badge key={value} variant="off" className="gap-1">
              {value}
              <button type="button" aria-label={`Remove ${value}`} onClick={() => onChange({ ...filter, values: filter.values.filter((item) => item !== value) })}>×</button>
            </Badge>
          ))}
        </div>
      ) : null}

      <div className="flex min-w-0 items-center gap-2">
        <Input
          aria-label={`Filter ${index + 1} value`}
          className="h-8 min-w-0 flex-1 text-xs"
          placeholder="Type a value"
          value={customValue}
          onFocus={() => { if (!open) { loadSuggestions(); setOpen(true); } }}
          onChange={(event) => setCustomValue(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addValue(customValue); } }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!customValue.trim() || filter.values.includes(customValue.trim()) || filter.values.length >= MAX_FILTER_VALUES}
          onClick={() => addValue(customValue)}
        >
          Add value
        </Button>
      </div>

      {availableSuggestions.length ? (
        <div className="flex flex-wrap items-center gap-1.5" aria-label={`Suggested values for ${filter.label}`}>
          <span className="text-muted-foreground text-xs">Observed:</span>
          {availableSuggestions.map((value) => (
            <Button key={value} type="button" variant="outline" size="xs" onClick={() => addValue(value)}>
              <Plus className="size-3" /> {value}
            </Button>
          ))}
        </div>
      ) : null}

      {!filter.values.length ? <FieldError>Choose or add at least one value.</FieldError> : null}
      {failure ? <span className="flex items-center gap-1 text-xs text-destructive">Couldn’t load observed values <Button type="button" variant="outline" size="xs" onClick={loadSuggestions}>Retry</Button></span> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The dialog
// ---------------------------------------------------------------------------

export function DerivedInputDialog({
  open,
  mode,
  value,
  isDriver,
  catalog,
  catalogStatus,
  usedAliases,
  valueDiscoveryRange,
  totalFilterCount,
  onOpenChange,
  onRetryCatalog,
  onConfirm,
}: {
  open: boolean;
  mode: "add" | "edit";
  /** The input being edited, or `null` when adding. */
  value: DerivedInputEditorValue | null;
  isDriver: boolean;
  catalog: SourceCatalog;
  catalogStatus: "loading" | "error" | "ready";
  /** Aliases already taken by *other* inputs. */
  usedAliases: readonly string[];
  valueDiscoveryRange: LabelValueDiscoveryRange;
  totalFilterCount: number;
  onOpenChange: (open: boolean) => void;
  onRetryCatalog: () => void;
  onConfirm: (value: DerivedInputEditorValue) => void;
}) {
  const [draft, setDraft] = useState<DerivedInputEditorValue | null>(value);
  const [offsetText, setOffsetText] = useState(value?.offsetSeconds ? formatOffset(value.offsetSeconds) : "");
  const [aliasEdited, setAliasEdited] = useState(mode === "edit");
  const [sourceQuery, setSourceQuery] = useState("");

  // Reopening is a fresh transaction: whatever the last cancelled attempt left
  // behind must not leak into this one. This synchronizes the dialog's local
  // transaction with the parent-controlled open/value pair.
  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- external dialog transaction reset
    setDraft(value);
    setOffsetText(value?.offsetSeconds ? formatOffset(value.offsetSeconds) : "");
    setAliasEdited(mode === "edit");
    setSourceQuery("");
  }, [open, value, mode]);

  const options = useMemo(() => {
    const needle = sourceQuery.trim().toLowerCase();
    const matches = needle
      ? catalog.filter((source) => sourceLabel(source).toLowerCase().includes(needle))
      : catalog;
    return matches.slice(0, 60);
  }, [catalog, sourceQuery]);

  const source = draft?.source ?? null;
  const admissible = source ? aggregationsFor(source.valueType) : [];
  const aliasTaken = draft ? usedAliases.includes(draft.alias) : false;
  const aliasMalformed = draft ? !DERIVED_ALIAS.test(draft.alias) : false;
  const filterBudget = totalFilterCount + (draft?.filters.length ?? 0);
  const percentileInvalid = Boolean(
    draft
    && draft.aggregation === "percentile"
    && (draft.percentileLevel === null || !(draft.percentileLevel > 0 && draft.percentileLevel < 1)),
  );
  const filtersIncomplete = Boolean(draft?.filters.some((filter) => !filter.values.length));
  let offsetError: string | undefined;
  try {
    const seconds = parseOffsetDuration(offsetText) ?? 0;
    if (source && seconds % source.granularitySeconds !== 0) offsetError = `Use a multiple of ${source.granularitySeconds}s.`;
  } catch (error) { offsetError = error instanceof Error ? error.message : "Invalid time offset"; }
  const blocked = !!offsetError || !draft || aliasTaken || aliasMalformed || percentileInvalid || filtersIncomplete
    || filterBudget > MAX_LABEL_FILTERS;

  function chooseSource(next: DerivedSourceVersion) {
    setDraft((current) => {
      const aggregation = current && aggregationsFor(next.valueType).includes(current.aggregation)
        ? current.aggregation
        : defaultAggregationFor(next.valueType);
      return {
        alias: aliasEdited && current ? current.alias : suggestAlias(next.definitionName, usedAliases),
        source: next,
        aggregation,
        percentileLevel: aggregation === "percentile" ? current?.percentileLevel ?? 0.99 : null,
        // Filters name this source's own labels, so a different source cannot
        // inherit them.
        filters: current && current.source.sourceMetricVersionId === next.sourceMetricVersionId ? current.filters : [],
        offsetSeconds: current?.offsetSeconds,
        missingPolicy: current?.missingPolicy ?? "omit",
      };
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{mode === "add" ? "Add input" : `Edit ${value?.alias ?? "input"}`}</DialogTitle>
            <DialogDescription>
            Nothing changes until you save. {isDriver
              ? "This input shapes the result rows, so it always supplies a value."
              : "Choose what happens when this input has no value for a base-metric row."}
            </DialogDescription>
          </DialogHeader>

          <div className="grid min-h-0 gap-3 overflow-y-auto overflow-x-hidden pr-1">
          <Field className="gap-1">
            <FieldLabel htmlFor="derived-input-source" className="text-xs">Metric version</FieldLabel>
            {catalogStatus === "loading" ? (
              <span className="text-muted-foreground flex items-center gap-2 text-xs"><Spinner className="size-3" /> Loading the metric catalog…</span>
            ) : catalogStatus === "error" ? (
              <Alert variant="danger">
                <AlertDescription className="flex items-center gap-2">
                  <span>The metric catalog could not be loaded.</span>
                  <Button variant="outline" size="xs" type="button" onClick={onRetryCatalog}>Retry</Button>
                </AlertDescription>
              </Alert>
            ) : (
              <Combobox<DerivedSourceVersion>
                items={options}
                filter={null}
                inputValue={source && !sourceQuery ? sourceLabel(source) : sourceQuery}
                onInputValueChange={(next, details) => {
                  if (details.reason === "input-change") setSourceQuery(next);
                }}
                onValueChange={(next: DerivedSourceVersion | null) => {
                  if (!next) return;
                  chooseSource(next);
                  setSourceQuery("");
                }}
                itemToStringLabel={(candidate: DerivedSourceVersion) => sourceLabel(candidate)}
                autoHighlight
              >
                <ComboboxInput
                  id="derived-input-source"
                  className="w-full"
                  placeholder="Search metrics and versions"
                  spellCheck={false}
                />
                <ComboboxContent>
                  <ComboboxEmpty>No metric version matches.</ComboboxEmpty>
                  <ComboboxList>
                    {options.map((candidate) => (
                      <ComboboxItem
                        key={candidate.sourceMetricVersionId}
                        value={candidate}
                        className="grid gap-0.5 text-xs"
                      >
                        <span className="flex items-center gap-1.5">
                          <span className="font-medium">{candidate.definitionName}</span>
                          <span className="font-mono text-[10px]">v{candidate.version}</span>
                          <Badge variant={candidate.isCurrent ? "ok" : "off"}>{candidate.isCurrent ? "current" : "historical"}</Badge>
                        </span>
                        <span className="text-muted-foreground">
                          {candidate.valueType} · {candidate.granularitySeconds}s · {candidate.labels.length ? candidate.labels.join(", ") : "no labels"}
                        </span>
                      </ComboboxItem>
                    ))}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
            )}
            <FieldDescription className="text-xs">The current version is offered first; the same metric may be used more than once.</FieldDescription>
          </Field>

          {draft ? (
            <>
              <Field>
                <FieldLabel htmlFor="derived-input-offset">Time offset</FieldLabel>
                <Input id="derived-input-offset" value={offsetText} placeholder="None · e.g. 1d or 1w" aria-invalid={!!offsetError}
                  onChange={(event) => {
                    setOffsetText(event.target.value);
                    try { setDraft({ ...draft, offsetSeconds: parseOffsetDuration(event.target.value) }); } catch { /* Invalid text blocks Save. */ }
                  }} />
                {offsetError ? <FieldError>{offsetError}</FieldError> : <FieldDescription>Read earlier data at the same time. 1d means 24 hours; 1w means 7 days.</FieldDescription>}
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field className="gap-1" data-invalid={aliasTaken || aliasMalformed || undefined}>
                  <FieldLabel htmlFor="derived-input-alias" className="text-xs">Name in the formula</FieldLabel>
                  <Input
                    id="derived-input-alias"
                    className="h-7 font-mono text-xs"
                    value={draft.alias}
                    aria-invalid={aliasTaken || aliasMalformed || undefined}
                    onChange={(event) => {
                      setAliasEdited(true);
                      setDraft({ ...draft, alias: event.target.value });
                    }}
                  />
                  {aliasMalformed ? (
                    <FieldError>Use lowercase letters, digits, and underscores, starting with a letter or underscore.</FieldError>
                  ) : aliasTaken ? (
                    <FieldError>Another input already uses {draft.alias}.</FieldError>
                  ) : (
                    <FieldDescription className="text-xs">This is what you type in the formula.</FieldDescription>
                  )}
                </Field>

                <Field className="gap-1">
                  <FieldLabel htmlFor="derived-input-aggregate" className="text-xs">Aggregate</FieldLabel>
                  <Select
                    items={admissible.map((aggregation) => ({ value: aggregation, label: AGGREGATION_LABELS[aggregation] }))}
                    value={draft.aggregation}
                    onValueChange={(next) => {
                      if (typeof next !== "string") return;
                      const aggregation = next as DerivedAggregation;
                      setDraft({
                        ...draft,
                        aggregation,
                        percentileLevel: aggregation === "percentile" ? draft.percentileLevel ?? 0.99 : null,
                      });
                    }}
                  >
                    <SelectTrigger id="derived-input-aggregate" size="sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {admissible.map((aggregation) => (
                        <SelectItem key={aggregation} value={aggregation}>{AGGREGATION_LABELS[aggregation]}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldDescription className="text-xs">
                    {draft.source.valueType === "string"
                      ? "A string metric has no arithmetic, so only distinct values can be counted."
                      : "Only aggregates this metric's value type supports are offered."}
                  </FieldDescription>
                </Field>

                {draft.aggregation === "percentile" ? (
                  <Field className="gap-1" data-invalid={percentileInvalid || undefined}>
                    <FieldLabel htmlFor="derived-input-percentile" className="text-xs">Percentile level</FieldLabel>
                    <Input
                      id="derived-input-percentile"
                      className="h-7 w-24 text-xs"
                      inputMode="decimal"
                      aria-invalid={percentileInvalid || undefined}
                      value={draft.percentileLevel === null ? "" : String(draft.percentileLevel)}
                      onChange={(event) => setDraft({
                        ...draft,
                        percentileLevel: event.target.value === "" ? null : Number(event.target.value),
                      })}
                    />
                    {percentileInvalid
                      ? <FieldError>Give one number strictly between 0 and 1, such as 0.99.</FieldError>
                      : <FieldDescription className="text-xs">Between 0 and 1.</FieldDescription>}
                  </Field>
                ) : null}

                {isDriver ? null : (
                  <Field className="gap-1">
                    <FieldTitle className="text-xs">When this input has no value</FieldTitle>
                    <ToggleGroup
                      aria-label="Missing value policy"
                      value={[draft.missingPolicy]}
                      onValueChange={([next]) => {
                        if (next === "omit" || next === "zero") setDraft({ ...draft, missingPolicy: next });
                      }}
                      size="sm"
                      variant="outline"
                      spacing={0}
                    >
                      <ToggleGroupItem value="omit">Omit the result point</ToggleGroupItem>
                      <ToggleGroupItem value="zero">Use zero</ToggleGroupItem>
                    </ToggleGroup>
                    <FieldDescription className="text-xs">Zero is an assertion about the data, not a default.</FieldDescription>
                  </Field>
                )}
              </div>

              <Collapsible defaultOpen>
                <CollapsibleTrigger render={<Button variant="ghost" size="xs" type="button" />}>
                  Filters <span className="text-muted-foreground">({draft.filters.length})</span>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="grid gap-2.5 pt-2">
                    {draft.filters.map((filter, index) => (
                      <DerivedInputFilterRow
                        key={`${filter.label}:${draft.offsetSeconds ?? 0}`}
                        index={index}
                        source={draft.source}
                        filter={filter}
                        filters={draft.filters}
                        valueDiscoveryRange={valueDiscoveryRange}
                        offsetSeconds={draft.offsetSeconds}
                        onChange={(next) => setDraft({
                          ...draft,
                          filters: draft.filters.map((existing, position) => position === index ? next : existing),
                        })}
                        onRemove={() => setDraft({ ...draft, filters: draft.filters.filter((_, position) => position !== index) })}
                      />
                    ))}
                    {draft.source.labels.length ? (
                      <div className="grid gap-1.5">
                        <span className="text-muted-foreground text-xs font-medium">Add condition</span>
                        <div className="flex flex-wrap gap-1.5">
                          {draft.source.labels.filter((label) => !draft.filters.some((filter) => filter.label === label)).map((label) => (
                            <Button
                              key={label}
                              aria-label={`Add ${label} condition`}
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={filterBudget >= MAX_LABEL_FILTERS}
                              onClick={() => setDraft({ ...draft, filters: [...draft.filters, { label, op: "in", values: [] }] })}
                            >
                              <Plus className="size-3" /> {label}
                            </Button>
                          ))}
                          {draft.filters.length === draft.source.labels.length ? (
                            <span className="text-muted-foreground text-xs">Every available label has a condition.</span>
                          ) : null}
                        </div>
                      </div>
                    ) : <span className="text-muted-foreground text-xs">This metric declares no labels.</span>}
                    {filterBudget > MAX_LABEL_FILTERS ? (
                      <Alert variant="danger"><AlertDescription>At most {MAX_LABEL_FILTERS} filters across every input.</AlertDescription></Alert>
                    ) : null}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            </>
          ) : (
            <FieldDescription>Choose a metric version to configure this input.</FieldDescription>
          )}
          </div>

          <DialogFooter>
            <Button variant="outline" type="button" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button
              type="button"
              disabled={blocked}
              onClick={() => { if (draft) onConfirm(draft); }}
            >
              {mode === "add" ? "Add input" : "Save input"}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

type PendingRemoval = { slot: number; alias: string; clears: string[] };

export function DerivedInputsStep({
  state,
  catalog,
  catalogStatus,
  valueDiscoveryRange,
  onChange,
  onRetryCatalog,
}: {
  state: DerivedAuthoringState;
  catalog: SourceCatalog;
  catalogStatus: "loading" | "error" | "ready";
  onChange: (state: DerivedAuthoringState) => void;
  valueDiscoveryRange: LabelValueDiscoveryRange;
  onRetryCatalog: () => void;
}) {
  const { draft } = state;
  const [editing, setEditing] = useState<{ mode: "add" } | { mode: "edit"; slot: number } | null>(null);
  const [removal, setRemoval] = useState<PendingRemoval | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const focusSlot = useRef<number | null>(null);
  const rowRefs = useRef(new Map<number, HTMLElement>());

  // Focus returns to the row the operator just acted on, not to the top of the
  // list: a dialog that dumps focus at the document start makes keyboard
  // authoring of eight inputs unusable.
  useEffect(() => {
    const slot = focusSlot.current;
    if (slot === null) return;
    focusSlot.current = null;
    rowRefs.current.get(slot)?.focus();
  });

  const editingInput = editing?.mode === "edit"
    ? draft.inputs.find((input) => input.slot === editing.slot) ?? null
    : null;
  const editingSource = editingInput
    ? catalog.find((source) => source.sourceMetricVersionId === editingInput.sourceMetricVersionId)
    : undefined;

  function commit(value: DerivedInputEditorValue) {
    if (!editing) return;
    if (editing.mode === "add") {
      const added = addConfiguredInput(state, value);
      const input = added.draft.inputs[added.draft.inputs.length - 1];
      const next = added.draft.inputs.length === 1
        ? seedBaseMetricDimensions(added, value.source.labels, createClientId)
        : applyExactNameAlignment(added, input!.slot, value.source.labels);
      focusSlot.current = input?.slot ?? null;
      setAnnouncement(`Added ${value.alias}. ${next.draft.inputs.length} of ${MAX_DERIVED_INPUTS} inputs.`);
      onChange(next);
    } else {
      focusSlot.current = editing.slot;
      setAnnouncement(`Saved ${value.alias}.`);
      onChange(updateConfiguredInput(state, editing.slot, value));
    }
    setEditing(null);
  }

  /** What a removal or a driver switch would silently discard, if anything. */
  function clearedBy(next: DerivedAuthoringState, alias: string, removedSlot: number | null): string[] {
    const clears: string[] = [];
    const hadAlignment = draft.inputs.some((input) =>
      input.slot !== removedSlot && (input.labelMappings.length > 0 || input.confirmedBroadcastDimensionIds.length > 0));
    const keepsAlignment = next.draft.inputs.some((input) =>
      input.labelMappings.length > 0 || input.confirmedBroadcastDimensionIds.length > 0);
    if (hadAlignment && !keepsAlignment) clears.push("every alignment answer");
    if (formulaTextReferences(state.formulaText, alias)) clears.push(`the formula, which names ${alias}`);
    const dependent = (state.draft.calculations ?? []).filter(c => removedSlot !== null && c.inputSlots.includes(removedSlot));
    if (dependent.length) {
      clears.push(`analysis inputs ${dependent.map(c => c.alias).join(", ")}`);
      if (dependent.some(c => formulaTextReferences(state.formulaText, c.alias))) clears.push("the formula using those analyses");
    }
    return clears;
  }

  function requestRemove(slot: number, alias: string) {
    const next = removeInput(state, slot);
    const clears = clearedBy(next, alias, slot);
    if (!clears.length) {
      setAnnouncement(`Removed ${alias}.`);
      onChange(next);
      return;
    }
    setRemoval({ slot, alias, clears });
  }

  function makePrimary(slot: number, alias: string) {
    if (slot === draft.driverSlot) return;
    const next = chooseDriver(state, slot);
    focusSlot.current = slot;
    setAnnouncement(`${alias} now shapes the result rows.`);
    onChange(next);
  }

  const atCapacity = draft.inputs.length >= MAX_DERIVED_INPUTS;
  const totalFilters = draft.inputs.reduce((total, input) => total + input.filters.length, 0);

  return (
    <div className="grid content-start gap-3">
      <span aria-live="polite" className="sr-only">{announcement}</span>

      <div className="grid gap-0.5">
        <h3 className="text-sm font-semibold">Inputs</h3>
        {draft.inputs.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            <span className="text-foreground block font-medium">No inputs yet</span>
            Add the first metric this equation reads.
          </p>
        ) : (
          <p className="text-muted-foreground text-xs">Each input pins one metric version.</p>
        )}
      </div>

      <div
        role={draft.inputs.length ? "radiogroup" : undefined}
        aria-label={draft.inputs.length ? "Input that shapes result rows" : undefined}
        className="grid grid-cols-1 items-stretch gap-2"
      >
        {draft.inputs.map((input) => {
          const source = catalog.find((candidate) => candidate.sourceMetricVersionId === input.sourceMetricVersionId);
          const isDriver = input.slot === draft.driverSlot;
          return (
            <article
              key={input.slot}
              aria-label={`${input.alias} input`}
              className={`flex min-w-0 flex-col rounded-lg border p-3 text-xs ${isDriver ? "border-primary/60 bg-primary/[0.04]" : "bg-card/30"}`}
            >
              <div className="flex min-w-0 items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-mono text-sm font-medium">{input.alias}{input.offsetSeconds ? <span className="ml-2 text-xs text-muted-foreground">{formatOffset(input.offsetSeconds)} ago</span> : null}</div>
                  <div className="text-muted-foreground truncate">{source ? `${source.definitionName} v${source.version}${source.isCurrent ? "" : " (historical)"}` : "Pinned version unavailable"}</div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button aria-label={`Edit input ${input.alias}`} title="Edit input" variant="ghost" size="icon-xs" type="button" onClick={() => setEditing({ mode: "edit", slot: input.slot })}><Pencil /></Button>
                  <Button aria-label={`Remove input ${input.alias}`} title="Remove input" variant="ghost" size="icon-xs" type="button" onClick={() => requestRemove(input.slot, input.alias)}><Trash2 /></Button>
                </div>
              </div>

              <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-[10px] uppercase tracking-wide">Aggregate</dt>
                  <dd className="truncate font-medium">{AGGREGATION_LABELS[input.aggregation]}{input.percentileLevel === null ? "" : ` ${input.percentileLevel}`}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-[10px] uppercase tracking-wide">Bucket</dt>
                  <dd className="truncate font-medium">{source ? `${source.granularitySeconds}s` : "—"}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-[10px] uppercase tracking-wide">Filters</dt>
                  <dd className="truncate font-medium">{input.filters.length || "None"}</dd>
                </div>
              </dl>

              <div className="mt-auto flex items-end justify-between gap-2 pt-3">
                <span className="text-muted-foreground min-w-0 leading-snug">
                  {isDriver
                    ? "Shapes the result rows."
                    : `Missing values ${input.missingPolicy === "omit" ? "omit the result" : "use zero"}.`}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  {input.aggregationConfirmed ? null : <Badge variant="warn">Needs review</Badge>}
                  <Button
                    ref={(element) => {
                      if (element) rowRefs.current.set(input.slot, element);
                      else rowRefs.current.delete(input.slot);
                    }}
                    role="radio"
                    aria-checked={isDriver}
                    aria-label={`${input.alias} shapes result rows`}
                    type="button"
                    variant={isDriver ? "default" : "outline"}
                    size="xs"
                    onClick={() => makePrimary(input.slot, input.alias)}
                  >{isDriver ? "Base" : "Make base"}</Button>
                </div>
              </div>
            </article>
          );
        })}

        <Button
          aria-label="Add input"
          type="button"
          variant="outline"
          disabled={atCapacity}
          className="h-8 w-full self-start gap-2 border-dashed bg-transparent"
          onClick={() => setEditing({ mode: "add" })}
        >
          <Plus className="size-4" />
          <span>{atCapacity ? "Input limit reached" : "Add input"}</span>
          <span className="text-muted-foreground text-xs font-normal">{draft.inputs.length} of {MAX_DERIVED_INPUTS}</span>
        </Button>
      </div>

      {removal ? (
        <Alert variant="warn" role="alert">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>Removing {removal.alias} also clears {removal.clears.join(" and ")}.</span>
            <Button
              variant="destructive"
              size="xs"
              type="button"
              onClick={() => {
                setAnnouncement(`Removed ${removal.alias}.`);
                onChange(removeInput(state, removal.slot));
                setRemoval(null);
              }}
            >
              Remove {removal.alias} anyway
            </Button>
            <Button variant="outline" size="xs" type="button" onClick={() => setRemoval(null)}>Keep {removal.alias}</Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <DerivedInputDialog
        open={editing !== null}
        mode={editing?.mode ?? "add"}
        value={editingInput && editingSource ? inputEditorValue(editingInput, editingSource) : null}
        isDriver={editing?.mode === "edit" ? editing.slot === draft.driverSlot : draft.inputs.length === 0}
        catalog={catalog}
        catalogStatus={catalogStatus}
        usedAliases={draft.inputs
          .filter((input) => !(editing?.mode === "edit" && input.slot === editing.slot))
          .map(({ alias }) => alias)}
        valueDiscoveryRange={valueDiscoveryRange}
        totalFilterCount={totalFilters - (editingInput?.filters.length ?? 0)}
        onOpenChange={(open) => { if (!open) setEditing(null); }}
        onRetryCatalog={onRetryCatalog}
        onConfirm={commit}
      />
    </div>
  );
}
