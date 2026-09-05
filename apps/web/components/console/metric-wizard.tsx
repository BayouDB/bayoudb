"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useFieldArray, useForm, useWatch } from "react-hook-form";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { isKeySelector } from "@/lib/db/metadata-types";
import { timestampPoliciesEqual, timestampSourceFromColumns } from "@/lib/db/timestamps";
import {
  definitionDraftSchema,
  definitionPayload,
  isBreakingDefinitionEdit,
  keyBindingFromSelection,
  keyBindingLines,
  nextLabelOutputName,
  selectionFromKeyBinding,
  type DefinitionDraftModel,
} from "@/lib/ui/authoring-model";
import { arraySourcePaths, MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT, payloadPaths, rankPaths, rowContextPaths, rowPathReadout, valueAtPath, type PayloadPath, type RowContextDiscovery } from "@/lib/ui/payload-paths";
import { previewSourceKey } from "@/lib/ui/sampling-model";
import { definitionDraftFromSuggestion, type SuggestionView } from "@/lib/ui/suggestion-model";
import { cn } from "@/lib/utils";
import { useConfirmationDialog } from "./confirmation-dialog";
import {
  beginAuthoringEvidence,
  failAuthoringEvidence,
  isAuthoringEvidenceStale,
  scheduleAuthoringValidation,
  validAuthoringEvidence,
  type AuthoringEvidence,
} from "./authoring-evidence";

import {
  api,
  catalogBase,
  decodePayload,
  keyValueText,
  metricBrowserUrl,
  type CatalogEntry,
  type CatalogFacet,
  type CatalogPage,
  type CatalogPayload,
  type Definition,
  type Descriptor,
  type Namespace,
  type PreviewResult,
  type ZenDiagnostic,
  type ZenEvaluateResult,
} from "./api";
import { useFirstRun } from "./first-run-provider";
import { PathField, type ExpressionReadout, type ExpressionValidationState } from "./path-field";
import { PayloadView } from "./payload-view";
import { Pane, Split, View, ViewHeader } from "./primitives";
import { GuidedAuthoringWorkspace } from "./wizard";

type CatalogPayloadResponse = Omit<CatalogPayload, "oversized"> | { oversized: { keyHash: string; encodedBytes: number } };

type DefinitionMutationResponse = {
  value: { definitionId: string; breaking: boolean; version: number; metricId: string };
  snapshotVersion: string;
  suggestionTransition?: "accepted" | "unchanged";
};
const EMPTY_CATALOG: CatalogPage = { entries: [], facets: [], limit: 200, truncated: false };
const EVENT_ROW_SOURCE = { kind: "event" } as const;
const SIMPLE_VALUE_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
type ExtractionMode = "basic" | "expression" | "advanced";

function extractionModeFor(draft: Pick<DefinitionDraftModel, "valueExpression" | "filterExpression" | "rowSource">): ExtractionMode {
  if (draft.rowSource.kind === "array" || draft.filterExpression.trim()) return "advanced";
  return draft.valueExpression.trim() && !SIMPLE_VALUE_PATH.test(draft.valueExpression.trim()) ? "expression" : "basic";
}

// Query observers begin loading only in the browser. Hold that transient state
// until hydration completes so wizard navigation has identical first markup.
const subscribeToHydration = () => () => {};
const clientHydrationSnapshot = () => true;
const serverHydrationSnapshot = () => false;

const blankDraft = (namespaceId: string): DefinitionDraftModel => ({
  namespaceId,
  name: "",
  description: "",
  enabled: true,
  descriptors: [],
  valueExpression: "",
  filterExpression: "",
  valueType: "numeric",
  rowSource: { kind: "event" },
  granularitySeconds: "30",
  labels: [],
  // New metrics inherit. Materializing the descriptor's current policy here
  // would silently pin it, so a later descriptor change would stop applying.
  timestampSource: null,
});

/** A saved definition reopened as an editable draft, bindings and all. */
export function fromDefinition(definition: Definition): DefinitionDraftModel {
  const encoding = definition.timestampEncoding === "epoch_seconds"
    ? "epochSeconds"
    : definition.timestampEncoding === "epoch_millis"
      ? "epochMillis"
      : "iso8601";
  const onFailure = definition.timestampFailurePolicy === "reject_output" ? "rejectOutput" : "wallClockFallback";
  return {
    namespaceId: definition.namespaceId,
    name: definition.name,
    description: definition.description ?? "",
    enabled: definition.enabled,
    descriptors: definition.descriptors.map(({ id, keyBinding }) => ({
      descriptorId: id,
      ...(keyBinding?.length ? { keyBinding: structuredClone(keyBinding) } : {}),
    })),
    valueExpression: definition.valueExpression,
    filterExpression: definition.filterExpression ?? "",
    valueType: definition.valueType,
    granularitySeconds: String(definition.granularitySeconds),
    rowSource: structuredClone(definition.rowSource),
    labels: structuredClone(definition.labels),
    // Reopening preserves inheritance rather than freezing today's descriptor
    // value into the draft, which would turn a no-op edit into an override.
    timestampSource: definition.timestampSource === "field"
      ? { kind: "field", path: definition.timestampPath ?? "", encoding, onFailure }
      : definition.timestampSource === "wall_clock"
        ? { kind: "wallClock" }
        : null,
  };
}

/** The extraction-preview identity; index bindings do not affect extraction. */
export function previewDraftOf(draft: DefinitionDraftModel) {
  return { ...definitionPayload(draft), descriptors: draft.descriptors.map(({ descriptorId }) => descriptorId) };
}

/** The metric scalar type observed in the selected sample, if extractable. */
export function observedValueType(
  eventJson: string,
  expression: string,
  readout: ExpressionReadout | null,
  rowDiscovery?: RowContextDiscovery | null,
): DefinitionDraftModel["valueType"] | null {
  const local = rowDiscovery && expression.startsWith("item.")
    ? rowDiscovery.itemPaths.find((path) => path.path === expression) ?? null
    : !rowDiscovery && eventJson && expression.trim()
      ? valueAtPath(eventJson, expression)
      : null;
  const localKind = local && "found" in local
    ? local.found && (local.kind === "number" || local.kind === "string") ? local.kind : null
    : local && local.sampleCount > 0 && (local.successfulKind === "number" || local.successfulKind === "string")
      ? local.successfulKind
      : null;
  const readoutKind = readout?.state === "value"
    ? readout.kind === "number" || readout.kind === "string" ? readout.kind : null
    : readout?.state === "values"
      && (readout.kind === "number" || readout.kind === "string")
      && readout.evaluated - readout.missing - readout.failed > 0
      ? readout.kind
      : null;
  const kind = localKind ?? readoutKind;
  if (kind === "number") return "numeric";
  return kind === "string" ? "string" : null;
}

function readoutOf(result: ZenEvaluateResult): ExpressionReadout {
  switch (result.outcome) {
    case "value":
      return { state: "value", kind: result.kind, text: result.text };
    case "values": {
      const successful = Math.max(0, result.evaluated - result.missing - result.failed);
      const kind = result.kind === "number" || result.kind === "string" || result.kind === "mixed" ? result.kind : null;
      const count = kind === "number"
        ? `${successful} numeric value${successful === 1 ? "" : "s"}`
        : kind === "string"
          ? `${successful} string value${successful === 1 ? "" : "s"}`
          : kind === "mixed"
            ? `${successful} mixed value${successful === 1 ? "" : "s"}`
            : "No successful values";
      const examples = successful > 0 && result.examples.length ? ` · ${result.examples.join(", ")}` : "";
      const failures = [
        result.missing ? `${result.missing} missing` : null,
        result.failed ? `${result.failed} failed` : null,
      ].filter((value): value is string => value !== null);
      return {
        state: "values",
        kind,
        text: `${count}${examples}${failures.length ? ` · ${failures.join(" · ")}` : ""}`,
        candidates: result.candidates,
        evaluated: result.evaluated,
        missing: result.missing,
        failed: result.failed,
      };
    }
    case "missing":
      return { state: "missing" };
    case "invalid":
      return { state: "invalid", start: result.diagnostic.start, end: result.diagnostic.end, message: result.diagnostic.message };
    default:
      return { state: "error", message: result.message };
  }
}
/** Debounced server-side evaluation for a non-path Zen expression. */
function useZenReadout({ expression, eventJson, payloadError, hasDiagnostics, section, rowSource, rowDiscovery }: {
  expression: string;
  eventJson: string;
  payloadError: string | null;
  hasDiagnostics: boolean;
  section: "value" | "filter";
  rowSource: DefinitionDraftModel["rowSource"];
  rowDiscovery?: RowContextDiscovery | null;
}): ExpressionReadout | null {
  const localItemPath = useMemo(
    () => section === "value"
      && rowSource.kind === "array"
      && rowDiscovery?.sourceState === "array"
      && (rowDiscovery.candidates ?? 0) <= MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT
      && expression.startsWith("item.")
      ? rowDiscovery.itemPaths.find((path) => path.path === expression) ?? null
      : null,
    [expression, rowDiscovery, rowSource, section],
  );
  const localItemReadout = useMemo<ExpressionReadout | null>(() => {
    if (!localItemPath || !rowDiscovery) return null;
    const missing = localItemPath.missingCount;
    const failed = localItemPath.failedCount + Math.max(0, rowDiscovery.candidates - rowDiscovery.itemObjects);
    const failures = [
      missing ? `${missing} missing` : null,
      failed ? `${failed} failed` : null,
    ].filter((value): value is string => value !== null);
    return {
      state: "values",
      kind: localItemPath.successfulKind,
      text: `${rowPathReadout(localItemPath)}${failures.length ? ` · ${failures.join(" · ")}` : ""}`,
      candidates: rowDiscovery.candidates,
      evaluated: rowDiscovery.candidates,
      missing,
      failed,
    };
  }, [localItemPath, rowDiscovery]);
  const locallyResolved = useMemo(
    () => Boolean(localItemReadout) || (rowSource.kind === "event" && (eventJson && expression.trim() ? valueAtPath(eventJson, expression).found : false)),
    [eventJson, expression, localItemReadout, rowSource],
  );
  const liveInput = useMemo(
    () => ({ expression, eventJson, section, rowSource }),
    [eventJson, expression, rowSource, section],
  );
  const debouncedInput = useDebouncedValue(liveInput);
  const enabled = Boolean(debouncedInput.expression.trim() && debouncedInput.eventJson)
    && !payloadError
    && !hasDiagnostics
    && !locallyResolved;
  const query = useQuery({
    queryKey: [
      "control",
      "definitions",
      "evaluate",
      debouncedInput.section,
      debouncedInput.expression,
      debouncedInput.eventJson,
      debouncedInput.rowSource,
    ],
    queryFn: ({ signal }) => api<ZenEvaluateResult>("/api/control/definitions/evaluate", {
      method: "POST",
      signal,
      body: JSON.stringify(debouncedInput),
    }),
    enabled,
  });
  const current = debouncedInput.expression === expression
    && debouncedInput.eventJson === eventJson
    && JSON.stringify(debouncedInput.rowSource) === JSON.stringify(rowSource);
  if (!current) return null;
  if (localItemReadout) return localItemReadout;
  if (!enabled) return null;
  if (query.error) return { state: "error", message: query.error.message };
  return query.data ? readoutOf(query.data) : null;
}

function useDebouncedValue<T>(value: T): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    return scheduleAuthoringValidation(() => setDebounced(value));
  }, [value]);
  return debounced;
}

/** Block/save state for the current expression and readout. */
export function expressionValidationState({
  valueExpression,
  expression,
  diagnostics,
  readout,
  current,
  checking,
  failed,
}: {
  valueExpression: string;
  expression: string;
  diagnostics: readonly ZenDiagnostic[];
  readout: ExpressionReadout | null;
  current: boolean;
  checking: boolean;
  failed: boolean;
}): ExpressionValidationState | null {
  if (!valueExpression.trim() || !expression.trim()) return null;
  if (!current || checking) return "checking";
  if (failed) return null;
  if (diagnostics.length || readout?.state === "missing" || (readout?.state === "values" && !readout.kind)) return "invalid";
  return "valid";
}

export function catalogEntryForSelection(
  entries: readonly CatalogEntry[],
  keyPaths: readonly string[],
  selection: Readonly<Record<string, readonly string[]>>,
): CatalogEntry | null {
  if (keyPaths.some((path) => !(selection[path]?.length))) return null;
  return entries.find((entry) => keyPaths.every((path) => selection[path]!.includes(entry.keyValues[path] ?? ""))) ?? null;
}
function expectedText(selector: Descriptor["selectors"][number]): string {
  if (!selector.expected) return "any scalar";
  if (selector.expected.type === "string") return JSON.stringify(selector.expected.value);
  if (selector.expected.type === "null") return "null";
  return String(selector.expected.value);
}

function CollapsibleSection({ label, children, forceOpen = false, className }: { label: string; children: React.ReactNode; forceOpen?: boolean; className?: string }) {
  if (forceOpen) {
    return (
      <section className={cn("rounded-lg border bg-card text-xs", className)}>
        <div className="border-b px-3 py-2 font-medium text-foreground">{label}</div>
        <div className="px-3 py-2.5 text-muted-foreground">{children}</div>
      </section>
    );
  }
  return (
    <Collapsible className={cn("rounded-lg border bg-card text-xs", className)}>
      <CollapsibleTrigger className="group flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-muted-foreground hover:text-foreground">
        <ChevronRight className="size-3.5 transition-transform group-data-[panel-open]:rotate-90" aria-hidden="true" />
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t px-3 py-2.5 text-muted-foreground">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

function KeyValueList({ children }: { children: React.ReactNode }) {
  return <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs [&_dd]:overflow-hidden [&_dd]:text-ellipsis [&_dd]:whitespace-nowrap [&_dd]:font-mono [&_dt]:whitespace-nowrap [&_dt]:font-mono [&_dt]:text-muted-foreground">{children}</dl>;
}

function PayloadFieldBrowser({
  paths,
  selectedValue,
  selectedLabels,
  onUseValue,
  onToggleLabel,
}: {
  paths: readonly PayloadPath[];
  selectedValue: string;
  selectedLabels: readonly string[];
  onUseValue: (path: string) => void;
  onToggleLabel: (path: string) => void;
}) {
  const scalar = paths.filter(({ leaf }) => leaf);
  const [query, setQuery] = useState("");
  const [focusedPath, setFocusedPath] = useState(selectedValue);
  const visible = rankPaths(scalar, query, 120);
  const focused = scalar.find(({ path }) => path === focusedPath)
    ?? scalar.find(({ path }) => path === selectedValue)
    ?? visible[0]
    ?? null;
  if (!scalar.length) return null;
  return (
    <section className="grid gap-2" aria-label="Observed payload fields">
      <div className="flex flex-wrap items-baseline gap-2">
        <FieldTitle className="text-xs">Fields in this event</FieldTitle>
        <span className="text-muted-foreground text-[11px]">Find a field, inspect it, then decide what it does.</span>
      </div>
      <InputGroup>
        <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput
          aria-label="Find an event field"
          placeholder="Find a field or path…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <InputGroupAddon align="inline-end"><InputGroupText>{visible.length} of {scalar.length}</InputGroupText></InputGroupAddon>
      </InputGroup>
      <div className="grid overflow-hidden rounded-lg border bg-card sm:grid-cols-[minmax(0,1fr)_minmax(15rem,0.7fr)]">
        <div className="max-h-80 overflow-auto border-b sm:border-r sm:border-b-0" role="listbox" aria-label="Event fields">
          {visible.length ? visible.map((field) => {
            const active = field.path === focused?.path;
            const measured = field.path === selectedValue;
            const labeled = selectedLabels.includes(field.path);
            return (
              <button
                key={field.path}
                type="button"
                role="option"
                aria-selected={active}
                className={cn(
                  "grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b px-2.5 py-2 text-left last:border-b-0 hover:bg-control-hover focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/55",
                  active && "bg-control-hover",
                )}
                onClick={() => setFocusedPath(field.path)}
              >
                <span className="min-w-0" style={{ paddingLeft: `${Math.max(0, field.depth - 1) * 12}px` }}>
                  <code className="block truncate text-xs">{field.path}</code>
                  <span className="text-muted-foreground block truncate text-[11px]">{field.preview}</span>
                </span>
                <span className="flex items-center gap-1">
                  {measured ? <Badge variant="info">Value</Badge> : null}
                  {labeled ? <Badge variant="ok">Label</Badge> : null}
                  {!measured && !labeled ? <span className="text-muted-foreground font-mono text-[10px]">{field.kind}</span> : null}
                </span>
              </button>
            );
          }) : <p className="text-muted-foreground p-4 text-xs">No fields match “{query}”.</p>}
        </div>
        <div className="grid content-start gap-3 p-3" aria-live="polite">
          {focused ? (
            <>
              <div className="grid gap-1">
                <span className="text-muted-foreground text-[10px] font-medium tracking-wide uppercase">Selected field</span>
                <code className="break-all text-sm">{focused.path}</code>
                <span className="text-muted-foreground text-xs">{focused.preview} · {focused.kind}</span>
              </div>
              <Button
                type="button"
                variant={focused.path === selectedValue ? "secondary" : "default"}
                size="sm"
                aria-label={focused.path === selectedValue ? `${focused.path} is the measured value` : `Measure ${focused.path}`}
                aria-pressed={focused.path === selectedValue}
                onClick={() => onUseValue(focused.path)}
              >
                {focused.path === selectedValue ? <Check aria-hidden="true" /> : null}
                {focused.path === selectedValue ? "Measured value" : "Measure this field"}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={selectedLabels.includes(focused.path) ? `Remove ${focused.path} label` : `Add ${focused.path} as label`}
                aria-pressed={selectedLabels.includes(focused.path)}
                onClick={() => onToggleLabel(focused.path)}
              >
                {selectedLabels.includes(focused.path) ? "Remove label" : "Add label"}
              </Button>
              <p className="text-muted-foreground text-[11px]">Labels let you group and compare series by values such as region or platform.</p>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function IndexValuePanel({
  descriptor,
  facets,
  entries,
  keyPaths,
  selection,
  eventJson,
  loading,
  error,
  onSelection,
  onFallback,
}: {
  descriptor: Descriptor;
  facets: readonly CatalogFacet[];
  entries: readonly CatalogEntry[];
  keyPaths: readonly string[];
  selection: Record<string, string[]>;
  eventJson: string;
  loading: boolean;
  error: string | null;
  onSelection: (selection: Record<string, string[]>) => void;
  onFallback: (json: string) => void;
}) {
  const matches = descriptor.selectors.filter((selector) => !isKeySelector(selector));
  const concrete = keyPaths.length === 0 || keyPaths.every((path) => selection[path]?.length);
  const ready = Boolean(eventJson) && (entries.length === 0 || concrete);

  return (
    <div className="grid gap-3" aria-label={`${descriptor.name} index selection`}>
      <div className="grid gap-0.5">
        <FieldTitle className="text-xs">{descriptor.name} index</FieldTitle>
        <FieldDescription className="text-xs">Choose the indexed values this metric applies to. The matching retained payload loads automatically.</FieldDescription>
      </div>

        {matches.length ? (
          <KeyValueList>
            {matches.map((selector, index) => (
              <Fragment key={`${selector.path}-${index}`}>
                <dt>{selector.path}</dt>
                <dd>matches {expectedText(selector)}</dd>
              </Fragment>
            ))}
          </KeyValueList>
        ) : null}

        {keyPaths.length ? (
          <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
            {keyPaths.map((path) => {
              const facet = facets.find((item) => item.path === path);
              const chosen = selection[path] ?? [];
              const current = chosen.length > 1 ? "__multiple__" : chosen[0] ?? "";
              const observed = new Set(facet?.values.map(({ value }) => value) ?? []);
              const values = [
                ...(facet?.values ?? []),
                ...chosen.filter((value) => !observed.has(value)).map((value) => ({ value, entries: 0 })),
              ];
              const selectionItems: ReadonlyArray<{ value: string | null; label: string }> = [
                { value: null, label: "Choose a value" },
                ...(chosen.length > 1 ? [{ value: "__multiple__", label: `${chosen.length} values selected` }] : []),
                ...values.map(({ value, entries: count }) => ({ value, label: `${keyValueText(value)} (${count})` })),
              ];
              return (
                <Field key={path} className="gap-1">
                  <FieldLabel htmlFor={`index-value-${path}`} className="text-xs">{path}</FieldLabel>
                  <Select<string> items={selectionItems} value={current || null} onValueChange={(value) => onSelection({ ...selection, [path]: value ? [value] : [] })}>
                    <SelectTrigger id={`index-value-${path}`} size="sm" className="w-full font-mono" aria-label={`Index value for ${path}`}><SelectValue placeholder="Choose a value" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={null} className="font-mono">Choose a value</SelectItem>
                      {chosen.length > 1 ? <SelectItem value="__multiple__" disabled className="font-mono">{chosen.length} values selected</SelectItem> : null}
                      {values.map(({ value, entries: count }) => <SelectItem key={`value:${value}`} value={value} className="font-mono">{keyValueText(value)} ({count})</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <FieldDescription className="text-xs">The saved index binding for this descriptor key.</FieldDescription>
                </Field>
              );
            })}
          </div>
        ) : (
          <Alert><AlertDescription>This descriptor has no variable keys. Its exact matches identify one index.</AlertDescription></Alert>
        )}

        {keyPaths.length ? (
          <CollapsibleSection label="Advanced: apply to multiple values">
            <div className="grid gap-3">
              {keyPaths.map((path) => {
                const facet = facets.find((item) => item.path === path);
                const chosen = selection[path] ?? [];
                return (
                  <Field key={path} className="gap-1">
                    <FieldTitle className="text-xs">{path}</FieldTitle>
                    <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-x-3 gap-y-2">
                      {(facet?.values ?? []).map(({ value, entries: count }, index) => {
                        const checkboxId = `index-multiple-${path}-${index}`;
                        return (
                          <div key={value} className="flex items-center gap-2">
                            <Checkbox
                              id={checkboxId}
                              checked={chosen.includes(value)}
                              onCheckedChange={(checked) => onSelection({
                                ...selection,
                                [path]: checked
                                  ? [...chosen, value]
                                  : chosen.filter((item) => item !== value),
                              })}
                            />
                            <Label htmlFor={checkboxId} className="text-xs">
                              <span className="font-mono">{keyValueText(value)}</span>{" "}
                              <span className="text-muted-foreground">({count})</span>
                            </Label>
                          </div>
                        );
                      })}
                    </div>
                    <FieldDescription className="text-xs">{chosen.length ? `${chosen.length} selected` : "No values selected"}</FieldDescription>
                  </Field>
                );
              })}
            </div>
          </CollapsibleSection>
        ) : null}

        {error ? <Alert variant="danger"><AlertDescription>{error}</AlertDescription></Alert> : null}
        {loading ? <Alert><AlertDescription>Loading the matching retained payload…</AlertDescription></Alert> : null}
        {!entries.length && !loading ? (
          <Field className="gap-1">
            <FieldLabel htmlFor="fallback-event" className="text-xs">Fallback JSON event</FieldLabel>
            <Textarea id="fallback-event" className="min-h-56 font-mono text-xs" rows={10} value={eventJson} onChange={(event) => onFallback(event.target.value)} spellCheck={false} />
            <FieldDescription className="text-xs">Available only because this descriptor has no retained index values.</FieldDescription>
          </Field>
        ) : eventJson ? (
          <CollapsibleSection label="View raw event">
            <div className="grid gap-2">
              <p><strong>Unredacted payload.</strong> It may contain sensitive fields.</p>
              <PayloadView json={eventJson} label="Automatically loaded grounding payload" />
            </div>
          </CollapsibleSection>
        ) : null}

      <span className="text-muted-foreground text-xs" role="status">
        {ready ? "Grounding payload ready." : loading ? "Loading the selected event…" : "Choose a value for every key."}
      </span>
    </div>
  );
}

function issueMap(draft: DefinitionDraftModel): Record<string, string> {
  const result = definitionDraftSchema.safeParse(draft);
  if (result.success) return {};
  return result.error.issues.reduce<Record<string, string>>((errors, issue) => {
    const path = issue.path.map(String).join(".");
    errors[path] ??= issue.message;
    return errors;
  }, {});
}

export function MetricWizard({
  descriptors,
  namespaces,
  initialNamespaceId,
  returnTo,
  definition,
  canReadSamples,
  suggestionId: initialSuggestionId,
}: {
  descriptors: Descriptor[];
  namespaces: Namespace[];
  /**
   * For a new metric, a validated `?namespace=` or the marked default. For an
   * edit, always the definition's persisted namespace — a URL alone is never
   * treated as a request to move a metric.
   */
  initialNamespaceId: string;
  /** A validated relative browser URL to return to, or null for a direct visit. */
  returnTo: string | null;
  definition?: Definition | null;
  canReadSamples: boolean;
  suggestionId?: string | null;
}) {
  const router = useRouter();
  const journey = useFirstRun();
  const queryClient = useQueryClient();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const defaultDraft = useMemo(
    () => (definition ? fromDefinition(definition) : blankDraft(initialNamespaceId)),
    [definition, initialNamespaceId],
  );
  const form = useForm<DefinitionDraftModel>({
    resolver: zodResolver(definitionDraftSchema),
    mode: "onChange",
    defaultValues: defaultDraft,
  });
  const { control, register, setValue, trigger } = form;
  const draft = useWatch({ control }) as DefinitionDraftModel;
  const labels = useFieldArray({ control, name: "labels" });
  const associations = useFieldArray({ control, name: "descriptors" });
  const formErrors = form.formState.errors;
  const timestampPathError = (formErrors.timestampSource as { path?: { message?: string } } | undefined)?.path?.message;
  const rowSourcePathError = (formErrors.rowSource as { path?: { message?: string } } | undefined)?.path?.message;

  const [sampleDescriptorId, setSampleDescriptorId] = useState(definition?.descriptors.find(({ enabled }) => enabled)?.id ?? definition?.descriptors[0]?.id ?? "");
  const [selectedKeyHash, setSelectedKeyHash] = useState<string | null>(null);
  const [source, setSource] = useState<"stored" | "pasted">("stored");
  const [fallbackJson, setFallbackJson] = useState("");
  const [previewEvidence, setPreviewEvidence] = useState<AuthoringEvidence<PreviewResult>>({ kind: "idle" });
  const [previewRefresh, setPreviewRefresh] = useState(0);
  const [message, setMessage] = useState<string | null>(initialSuggestionId ? "Opening suggestion as an editable draft…" : null);
  const [suggestionId, setSuggestionId] = useState<string | null>(initialSuggestionId ?? null);
  const [valueTypeChosen, setValueTypeChosen] = useState(Boolean(definition));
  const [valueTypeSource, setValueTypeSource] = useState(JSON.stringify(defaultDraft.rowSource));
  const [valueType, setValueType] = useState<DefinitionDraftModel["valueType"]>(defaultDraft.valueType);
  const [initializedCatalog, setInitializedCatalog] = useState<{ scope: string; updatedAt: number } | null>(null);
  const [appliedSuggestion, setAppliedSuggestion] = useState(false);
  const [filterOpen, setFilterOpen] = useState(Boolean(defaultDraft.filterExpression));
  const [guidedStep, setGuidedStep] = useState(definition ? 1 : 0);
  const [extractionMode, setExtractionMode] = useState<ExtractionMode>(() => extractionModeFor(defaultDraft));
  const [activePathTarget, setActivePathTarget] = useState<{ label: string; apply: (path: string) => void } | null>(null);
  const hasHydrated = useSyncExternalStore(subscribeToHydration, clientHydrationSnapshot, serverHydrationSnapshot);
  const sampleKeyPaths = useMemo(
    () => descriptors.find(({ id }) => id === sampleDescriptorId)?.selectors.filter(isKeySelector).map(({ path }) => path) ?? [],
    [descriptors, sampleDescriptorId],
  );
  const selectedDescriptor = useMemo(
    () => descriptors.find(({ id }) => id === sampleDescriptorId) ?? null,
    [descriptors, sampleDescriptorId],
  );
  const bindingSelection = useMemo(
    () => selectionFromKeyBinding(draft.descriptors.find(({ descriptorId }) => descriptorId === sampleDescriptorId)?.keyBinding),
    [draft.descriptors, sampleDescriptorId],
  );
  const scopeBase = sampleDescriptorId ? catalogBase({ kind: "descriptor", descriptorId: sampleDescriptorId }) : "";
  const catalogQuery = useQuery({
    queryKey: ["control", "catalog", scopeBase, 200],
    queryFn: ({ signal }) => api<CatalogPage>(`${scopeBase}?limit=200`, { signal }),
    enabled: Boolean(scopeBase && canReadSamples),
    refetchInterval: selectedDescriptor ? 1_000 : false,
    refetchIntervalInBackground: false,
  });
  const catalog = catalogQuery.data ?? EMPTY_CATALOG;

  // Once a catalog finishes loading for a given scope, pick the entry matching the
  // association's bound values (or the first one) and start reading from it. Runs
  // at render under a state guard (render-time setState is the documented React
  // pattern for "adjust state when a prop changes"); no effect, no ref mutation.
  if (
    sampleDescriptorId
    && canReadSamples
    && catalogQuery.data
    && (
      initializedCatalog?.scope !== scopeBase
      || initializedCatalog.updatedAt !== catalogQuery.dataUpdatedAt
    )
  ) {
    setInitializedCatalog({ scope: scopeBase, updatedAt: catalogQuery.dataUpdatedAt });
    const bound = Object.entries(bindingSelection).filter(([, values]) => values.length);
    if (sampleKeyPaths.length > 0 && bound.length === 0) {
      setSelectedKeyHash(null);
    } else {
      const first = catalogQuery.data.entries.find((entry) =>
        bound.every(([path, values]) => values.includes(entry.keyValues[path] ?? ""))) ?? catalogQuery.data.entries[0];
      if (first) {
        setSource("stored");
        setSelectedKeyHash(first.keyHash);
      } else {
        setSource("pasted");
        setSelectedKeyHash(null);
      }
    }
  } else if (!sampleDescriptorId || !canReadSamples) {
    if (source !== "pasted") setSource("pasted");
    if (selectedKeyHash !== null) setSelectedKeyHash(null);
  }

  const payloadQuery = useQuery({
    queryKey: ["control", "catalog-payload", scopeBase, selectedKeyHash],
    queryFn: ({ signal }) => api<CatalogPayloadResponse>(`${scopeBase}/${selectedKeyHash}`, { signal }),
    enabled: Boolean(scopeBase && selectedKeyHash && source === "stored"),
  });
  const oversized = payloadQuery.data && "oversized" in payloadQuery.data ? payloadQuery.data.oversized : null;
  const storedEventJson = useMemo(
    () => payloadQuery.data && !("oversized" in payloadQuery.data) ? decodePayload(payloadQuery.data) : "",
    [payloadQuery.data],
  );
  const eventJson = source === "stored" ? storedEventJson : fallbackJson;
  const parsedPayload = useMemo(() => payloadPaths(eventJson), [eventJson]);
  const arrayMode = draft.rowSource.kind === "array";
  const arrayPathDiscovery = useMemo(() => arraySourcePaths(eventJson), [eventJson]);
  const rowDiscovery = useMemo(
    () => rowContextPaths(eventJson, draft.rowSource.kind === "array" ? draft.rowSource.path : ""),
    [draft.rowSource, eventJson],
  );
  const expressionPaths = arrayMode
    ? [...rowDiscovery.itemPaths, ...rowDiscovery.eventPaths]
    : parsedPayload.paths;
  const rowSourceStatus = arrayMode
    ? rowDiscovery.sourceState === "array"
      ? rowDiscovery.candidates > MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT
        ? `Array source contains more than ${MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT.toLocaleString("en-US")} items.`
        : `Array · ${rowDiscovery.candidates} item${rowDiscovery.candidates === 1 ? "" : "s"}`
      : rowDiscovery.sourceState === "missing"
        ? "Array source is missing or null in this sample."
        : rowDiscovery.sourceState === "non-array"
          ? "Array source is not an array in this sample."
          : null
    : null;
  const itemLabelPaths = rowDiscovery.itemPaths.map((path) => ({ ...path, path: path.relativePath }));
  const eventLabelPaths = parsedPayload.paths;
  const catalogError = catalogQuery.error?.message
    ?? payloadQuery.error?.message
    ?? (oversized ? `Catalog payload ${oversized.keyHash} is too large to display (${oversized.encodedBytes} encoded bytes).` : null);
  const catalogLoading = hasHydrated && catalogQuery.isLoading;
  const payloadLoading = hasHydrated && payloadQuery.isLoading;
  const bindableFacets = useMemo(
    () => draft.descriptors.some(({ descriptorId }) => descriptorId === sampleDescriptorId)
      ? catalog.facets.filter(({ path }) => sampleKeyPaths.includes(path))
      : [],
    [catalog.facets, draft.descriptors, sampleDescriptorId, sampleKeyPaths],
  );
  const suggestionQuery = useQuery({
    queryKey: ["control", "suggestions"],
    queryFn: ({ signal }) => api<{ suggestions: SuggestionView[] }>("/api/control/suggestions", { signal }),
    enabled: Boolean(initialSuggestionId && !definition),
  });

  useEffect(() => {
    if (!initialSuggestionId || definition || !suggestionQuery.data || appliedSuggestion) return;
    const suggestion = suggestionQuery.data.suggestions.find(({ id }) => id === initialSuggestionId);
    const suggested = suggestion ? definitionDraftFromSuggestion(suggestion, draft.namespaceId) : null;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setAppliedSuggestion(true);
      if (!suggested) {
        setMessage("That metric suggestion is no longer available as an editable draft.");
        return;
      }
      form.reset(suggested.draft);
      setFilterOpen(Boolean(suggested.draft.filterExpression));
      setExtractionMode(extractionModeFor(suggested.draft));
      setValueType(suggested.draft.valueType);
      setValueTypeChosen(true);
      setSampleDescriptorId(suggested.draft.descriptors[0]?.descriptorId ?? "");
      setSuggestionId(suggested.suggestionId);
      setInitializedCatalog(null);
      setMessage("Suggestion opened as an editable draft. Nothing has been applied.");
    });
    return () => {
      active = false;
    };
  }, [appliedSuggestion, definition, draft.namespaceId, form, initialSuggestionId, suggestionQuery.data]);
  // Surface a suggestion fetch failure in the same status banner the one-shot
  // success path uses. Render-time, guarded by equality so it cannot loop.
  if (suggestionQuery.error && message !== suggestionQuery.error.message) {
    setMessage(suggestionQuery.error.message);
  }

  const validationInput = useMemo(
    () => ({ valueExpression: draft.valueExpression, filterExpression: draft.filterExpression }),
    [draft.filterExpression, draft.valueExpression],
  );
  const debouncedValidationInput = useDebouncedValue(validationInput);
  const validationQuery = useQuery({
    queryKey: ["control", "definitions", "validate", debouncedValidationInput.valueExpression, debouncedValidationInput.filterExpression],
    queryFn: ({ signal }) => api<{ diagnostics: ZenDiagnostic[] }>("/api/control/definitions/validate", {
      method: "POST",
      signal,
      body: JSON.stringify(debouncedValidationInput),
    }),
    enabled: Boolean(debouncedValidationInput.valueExpression.trim()),
  });
  const validationCurrent = debouncedValidationInput.valueExpression === draft.valueExpression
    && debouncedValidationInput.filterExpression === draft.filterExpression;
  const diagnostics = validationCurrent ? validationQuery.data?.diagnostics ?? [] : [];
  const zenState = !draft.valueExpression.trim()
    ? "invalid"
    : !validationCurrent || validationQuery.isFetching
      ? "checking"
      : validationQuery.error || diagnostics.length
        ? "invalid"
        : "valid";
  const valueDiagnostics = diagnostics.filter(({ section }) => section === "value");
  const filterDiagnostics = diagnostics.filter(({ section }) => section === "filter");
  const valueReadout = useZenReadout({
    expression: draft.valueExpression,
    eventJson,
    payloadError: parsedPayload.error,
    hasDiagnostics: valueDiagnostics.length > 0,
    section: "value",
    rowSource: draft.rowSource,
    rowDiscovery,
  });
  const filterReadout = useZenReadout({
    expression: draft.filterExpression,
    eventJson,
    payloadError: parsedPayload.error,
    hasDiagnostics: filterDiagnostics.length > 0,
    section: "filter",
    rowSource: EVENT_ROW_SOURCE,
  });
  const valueValidationState = expressionValidationState({
    valueExpression: draft.valueExpression,
    expression: draft.valueExpression,
    diagnostics: valueDiagnostics,
    readout: valueReadout,
    current: validationCurrent,
    checking: validationQuery.isFetching,
    failed: Boolean(validationQuery.error),
  });
  const filterValidationState = expressionValidationState({
    valueExpression: draft.valueExpression,
    expression: draft.filterExpression,
    diagnostics: filterDiagnostics,
    readout: filterReadout,
    current: validationCurrent,
    checking: validationQuery.isFetching,
    failed: Boolean(validationQuery.error),
  });
  const observedType = observedValueType(eventJson, draft.valueExpression, valueReadout, arrayMode ? rowDiscovery : null);
  // The observed type follows the expression until the operator freezes it.
  // Both syncs run at render under equality guards so they cannot loop, rather
  // than as effects that would trigger a second render after the first.
  if (!valueTypeChosen && observedType && valueType !== observedType) {
    setValueType(observedType);
  }
  if (draft.valueType !== valueType) {
    setValue("valueType", valueType, { shouldDirty: valueTypeChosen, shouldValidate: true });
  }
  const valueTypeBlocked = arrayMode && !valueTypeChosen && !observedType;

  // What "Descriptor default" actually resolves to for the current selection.
  // Shown rather than silently applied, and a conflict blocks preview and save
  // because one metric is evaluated once and there is no precedence to pick a
  // winner — the operator sets an explicit override instead.
  const inheritedTimestamp = useMemo(() => {
    const selected = draft.descriptors
      .map(({ descriptorId }) => descriptors.find(({ id }) => id === descriptorId))
      .filter((descriptor): descriptor is Descriptor => descriptor !== undefined);
    if (!selected.length) {
      return { summary: "Select a descriptor to see the inherited timestamp.", conflict: null as string | null };
    }
    const policies = selected.map((descriptor) => timestampSourceFromColumns(descriptor, `descriptor ${descriptor.id}`));
    const [first] = policies;
    if (first && policies.some((policy) => !timestampPoliciesEqual(first, policy))) {
      return {
        summary: "",
        conflict: "Select an override because the chosen descriptors have different timestamp defaults.",
      };
    }
    const text = !first
      ? "Arrival time"
      : first.kind === "wallClock"
        ? "Arrival time"
        : `${first.path} (${first.encoding}, ${first.onFailure === "rejectOutput" ? "reject output" : "fall back to arrival time"})`;
    return { summary: `Inherited from the selected descriptor: ${text}.`, conflict: null as string | null };
  }, [descriptors, draft.descriptors]);
  const structuralErrors = useMemo(() => issueMap(draft), [draft]);
  const previewDraft = useMemo(() => previewDraftOf(draft), [draft]);
  const sourceKey = previewSourceKey(previewDraft, source, eventJson, selectedKeyHash);
  const validPreview = validAuthoringEvidence(previewEvidence);
  const shownPreview = validPreview?.value ?? null;
  const previewStale = isAuthoringEvidenceStale(previewEvidence, sourceKey);
  const shownScalarRow = shownPreview?.rowSource?.kind === "event" ? shownPreview.items?.[0] : undefined;
  const rowSourceIdentity = JSON.stringify(draft.rowSource);
  if (valueTypeSource !== rowSourceIdentity) {
    setValueTypeSource(rowSourceIdentity);
    setValueTypeChosen(false);
    setPreviewEvidence({ kind: "idle" });
  }

  function chooseValueType(nextValueType: DefinitionDraftModel["valueType"]) {
    setValueTypeChosen(true);
    setValueType(nextValueType);
  }

  function chooseRowSource(path: string) {
    setValue("rowSource", { kind: "array", path }, { shouldDirty: true, shouldValidate: true });
  }

  function setOneValuePerEvent() {
    if (form.getValues("labels").some((label) => label.source === "item")) {
      setMessage("Change item-scoped labels to Event or remove them before using one value per event.");
      return;
    }
    setValue("rowSource", EVENT_ROW_SOURCE, { shouldDirty: true, shouldValidate: true });
  }
  function bindValues(selection: Record<string, string[]>) {
    const keyBinding = keyBindingFromSelection(selection);
    const index = draft.descriptors.findIndex(({ descriptorId }) => descriptorId === sampleDescriptorId);
    if (index < 0) return;
    associations.update(index, { descriptorId: sampleDescriptorId, ...(keyBinding ? { keyBinding } : {}) });
    void trigger("descriptors");
  }

  function chooseSampleDescriptor(id: string) {
    setSampleDescriptorId(id);
    setSelectedKeyHash(null);
    setFallbackJson("");
    setInitializedCatalog(null);
    if (id && !draft.descriptors.some(({ descriptorId }) => descriptorId === id)) {
      associations.append({ descriptorId: id });
    }
  }

  function selectIndexValues(selection: Record<string, string[]>) {
    bindValues(selection);
    const entry = catalogEntryForSelection(catalog.entries, sampleKeyPaths, selection);
    if (entry) {
      setSource("stored");
      setSelectedKeyHash(entry.keyHash);
    } else {
      setSelectedKeyHash(null);

      setFallbackJson("");
    }
  }
  function setLabelPath(index: number, path: string) {
    const label = form.getValues(`labels.${index}`);
    const nextName = nextLabelOutputName(label.name, label.path, path);
    setValue(`labels.${index}.path`, path, { shouldDirty: true, shouldValidate: true });
    if (nextName !== null) setValue(`labels.${index}.name`, nextName, { shouldDirty: true, shouldValidate: true });
  }

  function toggleObservedLabel(path: string) {
    const existing = draft.labels.findIndex((label) => label.source === "event" && label.path === path);
    if (existing >= 0) {
      labels.remove(existing);
      return;
    }
    const base = nextLabelOutputName("", "", path) ?? path.split(".").at(-1) ?? "label";
    const taken = new Set(draft.labels.map(({ name }) => name));
    let name = base;
    let suffix = 2;
    while (taken.has(name)) name = `${base}_${suffix++}`;
    labels.append({ name, path, source: "event" });
  }

  function chooseExtractionMode(mode: ExtractionMode) {
    setExtractionMode(mode);
    setActivePathTarget(null);
    setGuidedStep(mode === "advanced" ? 1 : 0);
  }

  function setFallbackEvent(json: string) {
    setSource("pasted");
    setSelectedKeyHash(null);
    setFallbackJson(json);
  }

  function runPreview(): boolean {
    const parsed = definitionDraftSchema.safeParse(draft);
    if (!parsed.success || zenState !== "valid" || diagnostics.length) {
      void trigger();
      setMessage("Resolve structural and Zen expression errors before previewing.");
      return false;
    }
    if (!eventJson || parsedPayload.error) {
      setMessage(parsedPayload.error ?? "Select a retained event instance before previewing.");
      return false;
    }
    setMessage(null);
    setPreviewRefresh((value) => value + 1);
    return true;
  }

  const previewReady = definitionDraftSchema.safeParse(draft).success
    && zenState === "valid"
    && diagnostics.length === 0
    && Boolean(eventJson)
    && !parsedPayload.error;
  useEffect(() => {
    if (!previewReady) return;
    const controller = new AbortController();
    const fingerprint = sourceKey;
    const cancel = scheduleAuthoringValidation(() => {
      setPreviewEvidence((current) => beginAuthoringEvidence(current, fingerprint));
      void api<PreviewResult>("/api/control/definitions/preview", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({ draft: definitionPayload(draft), eventJson }),
      }).then((result) => {
        if (!controller.signal.aborted) setPreviewEvidence({ kind: "valid", fingerprint, value: result });
      }).catch((cause) => {
        if (controller.signal.aborted) return;
        setPreviewEvidence((current) => failAuthoringEvidence(
          current,
          fingerprint,
          cause instanceof Error ? cause.message : "Preview failed.",
        ));
      });
    });
    return () => {
      cancel();
      controller.abort();
    };
  }, [draft, eventJson, previewReady, previewRefresh, sourceKey]);

  const saveMutation = useMutation({
    mutationFn: (model: DefinitionDraftModel) => definition
      ? api<DefinitionMutationResponse>(`/api/control/definitions/${definition.id}`, {
          method: "PATCH",
          body: JSON.stringify({ ...definitionPayload(model), revision: definition.revision }),
        })
      : api<DefinitionMutationResponse>("/api/control/definitions", {
          method: "POST",
          body: JSON.stringify({ ...definitionPayload(model), ...(suggestionId ? { suggestionId } : {}) }),
        }),
  });

  async function save() {
    const parsed = definitionDraftSchema.safeParse(draft);
    if (!parsed.success || zenState !== "valid" || diagnostics.length) {
      await trigger();
      setMessage("Resolve structural and Zen expression errors before saving.");
      return;
    }
    const breaking = definition ? isBreakingDefinitionEdit(definition, draft, descriptors) : false;
    if (breaking && !await confirm({
      title: "Save this identity change as a new metric version?",
      description: "The old metric version and its history will be preserved.",
      confirmLabel: "Save new version",
    })) return;

    setMessage(null);
    try {
      const result = await saveMutation.mutateAsync(draft);
      journey.mergeRequiredSnapshotVersion(result.snapshotVersion);
      journey.setSeed({
        ...(journey.seed ?? {
          eventJson: eventJson ?? "",
          descriptorId: sampleDescriptorId || null,
          descriptorName: descriptors.find(({ id }) => id === sampleDescriptorId)?.name ?? null,
          keyHash: selectedKeyHash,
          requiredSnapshotVersion: null,
          metric: null,
          equation: null,
        }),
        metric: {
          namespaceId: draft.namespaceId,
          definitionId: result.value.definitionId,
          metricId: result.value.metricId,
          name: draft.name,
        },
        equation: null,
      });
      await queryClient.invalidateQueries({ queryKey: ["control", "catalog", draft.namespaceId], exact: true });
      await queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true });
      if (suggestionId) {
        await queryClient.invalidateQueries({ queryKey: ["control", "suggestions"], exact: true });
      }
      setMessage(result.value.breaking
        ? `Saved as metric version v${result.value.version} (${result.value.metricId}). Historical identity was preserved.`
        : suggestionId && result.suggestionTransition === "accepted"
          ? `Definition saved as v${result.value.version}; suggestion accepted.`
          : suggestionId
            ? `Definition saved as v${result.value.version}, but the suggestion status was unchanged.`
            : `Definition saved as v${result.value.version}.`);
      router.replace(metricBrowserUrl({
        namespaceId: draft.namespaceId,
        kind: "all",
        selected: result.value.definitionId,
        notice: "metric-created",
      }));
      router.refresh();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "Could not save definition.");
    }
  }

  const previewPending = previewEvidence.kind === "pending";
  const pending = previewPending || saveMutation.isPending;
  const eventBlocked = !sampleDescriptorId
    ? "Choose the descriptor/index this metric applies to."
    : catalogLoading || payloadLoading
      ? "Wait for the selected index payload to load."
      : !eventJson
        ? "Choose index values and load their retained payload."
        : parsedPayload.error;
  const chooseBlocked = eventBlocked
    ?? (!draft.valueExpression.trim()
      ? "Choose the field this metric should measure."
      : zenState === "checking"
        ? "Checking the selected value…"
        : zenState !== "valid" || valueDiagnostics.length
          ? "Choose a value that can be extracted from this event."
          : null);
  const extractionStructuralError = Object.entries(structuralErrors)
    .find(([name]) => name !== "name")?.[1] ?? null;
  const extractionBlocked = inheritedTimestamp.conflict
    ?? (valueTypeBlocked
      ? "Choose Numeric or String for this array value."
      : extractionStructuralError
        ? "Resolve the highlighted extraction fields."
        : zenState === "checking"
          ? "Zen expressions are still being checked."
          : zenState !== "valid" || diagnostics.length
            ? "Resolve the Zen expression errors."
            : null);
  const reviewBlocked = structuralErrors.name
    ?? structuralErrors.descriptors
    ?? (valueTypeBlocked ? "Choose a value type before saving." : null);
  const hasSuccessfulValueReadout = valueReadout?.state === "value"
    ? valueReadout.kind === "number" || valueReadout.kind === "string"
    : valueReadout?.state === "values"
      ? (valueReadout.kind === "number" || valueReadout.kind === "string")
        && valueReadout.evaluated - valueReadout.missing - valueReadout.failed > 0
      : !arrayMode
        ? Boolean(
          eventJson
          && draft.valueExpression.trim()
          && (() => {
            const value = valueAtPath(eventJson, draft.valueExpression);
            return value.found && (value.kind === "number" || value.kind === "string");
          })(),
        )
        : rowDiscovery.itemPaths.some((path) =>
          path.path === draft.valueExpression
          && path.sampleCount > 0
          && (path.successfulKind === "number" || path.successfulKind === "string"));
  const visibleMessage = message ?? validationQuery.error?.message ?? null;

  return (
    <View hasToolbar={false}>
      <ViewHeader
        title={definition ? `Edit ${definition.name}` : "New metric"}
        caption={definition ? `current v${definition.version} · ${definition.metricId}` : "Author over a retained real event"}
        actions={
          <Button
            variant="outline"
            size="sm"
            type="button"
            onClick={() => {
              router.push(returnTo ?? metricBrowserUrl({ namespaceId: draft.namespaceId, kind: "all" }));
            }}
          >
            Back to metrics
          </Button>
        }
      />
      <GuidedAuthoringWorkspace
        currentStep={guidedStep}
        onStepChange={(step) => {
          setActivePathTarget(null);
          setGuidedStep(step);
        }}
        recipe={(
          <>
            <span className="text-muted-foreground">Build with</span>
            <ToggleGroup
              aria-label="Extraction mode"
              value={[extractionMode]}
              onValueChange={([next]) => { if (next) chooseExtractionMode(next as ExtractionMode); }}
              size="sm"
              variant="outline"
              spacing={0}
            >
              <ToggleGroupItem value="basic">Basic</ToggleGroupItem>
              <ToggleGroupItem value="expression">Expression</ToggleGroupItem>
              <ToggleGroupItem value="advanced">Advanced</ToggleGroupItem>
            </ToggleGroup>
            <span className="mx-1 h-4 border-l" aria-hidden="true" />
            <span>{selectedDescriptor?.name ?? "Event not chosen"}</span>
            <ChevronRight className="size-3" aria-hidden="true" />
            <strong className="text-foreground font-mono">{draft.valueExpression || "Value not chosen"}</strong>
            <ChevronRight className="size-3" aria-hidden="true" />
            <span>{draft.name || "Unnamed metric"}</span>
          </>
        )}
        steps={[
        {
          id: "metric-choose",
          label: "Choose",
          title: "What should this metric measure?",
          description: "Choose one real event and one value. Add breakdowns only when they help answer a question.",
          blocked: chooseBlocked,
          content: (
            <div className="grid max-w-3xl gap-4">
              <Field data-invalid={!sampleDescriptorId || undefined} className="gap-1">
                <FieldLabel htmlFor="sample-descriptor" className="text-xs">Descriptor / index</FieldLabel>
                <Select items={[{ value: null, label: "Choose a descriptor" }, ...descriptors.filter(({ enabled }) => enabled).map((descriptor) => ({ value: descriptor.id, label: descriptor.name }))]} value={sampleDescriptorId || null} onValueChange={(value) => chooseSampleDescriptor(value ?? "")}>
                  <SelectTrigger id="sample-descriptor" size="sm" className="w-full"><SelectValue placeholder="Choose a descriptor" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={null}>Choose a descriptor</SelectItem>
                    {descriptors.filter(({ enabled }) => enabled).map((descriptor) => <SelectItem key={`value:${descriptor.id}`} value={descriptor.id}>{descriptor.name}</SelectItem>)}
                  </SelectContent>
                </Select>
                <FieldDescription className="text-xs">Selecting a descriptor exposes its key values here and loads the matching retained payload.</FieldDescription>
                {!sampleDescriptorId && eventBlocked ? <FieldError>{eventBlocked}</FieldError> : null}
              </Field>
              {selectedDescriptor ? (
                <div className="grid gap-3">
                  <IndexValuePanel
                    descriptor={selectedDescriptor}
                    facets={bindableFacets}
                    entries={catalog.entries}
                    keyPaths={sampleKeyPaths}
                    selection={bindingSelection}
                    eventJson={eventJson}
                    loading={catalogLoading || payloadLoading}
                    error={catalogError ?? parsedPayload.error}
                    onSelection={selectIndexValues}
                    onFallback={setFallbackEvent}
                  />
                  {extractionMode === "basic" ? (
                    <PayloadFieldBrowser
                      paths={parsedPayload.paths}
                      selectedValue={draft.valueExpression}
                      selectedLabels={draft.labels.filter(({ source }) => source === "event").map(({ path }) => path)}
                      onUseValue={(path) => setValue("valueExpression", path, { shouldDirty: true, shouldValidate: true })}
                      onToggleLabel={toggleObservedLabel}
                    />
                  ) : (
                    <div className="grid max-w-2xl gap-2 rounded-lg border bg-card p-3">
                      <PathField
                        id="guided-value-expression"
                        label="Value expression"
                        value={draft.valueExpression}
                        onChange={(value) => setValue("valueExpression", value, { shouldDirty: true, shouldValidate: true })}
                        paths={parsedPayload.paths}
                        payload={eventJson}
                        mode="expression"
                        placeholder="payload.amount / 100"
                        hint="Enter a field path or a Zen expression. Validation runs as you type."
                        error={formErrors.valueExpression?.message ?? null}
                        invalid={Boolean(formErrors.valueExpression || valueDiagnostics.length)}
                        evaluation={valueReadout}
                        diagnostics={valueDiagnostics}
                        validationState={valueValidationState}
                      />
                      <p className="text-muted-foreground text-xs">
                        Need array fan-out, filters, scoped labels, or timestamp overrides? Choose <strong className="text-foreground">Advanced</strong> above to open those controls directly.
                      </p>
                    </div>
                  )}
                  {draft.valueExpression ? (
                    <Alert variant={chooseBlocked ? "warn" : "info"} role="status">
                      <AlertDescription>
                        <strong className="font-mono">{draft.valueExpression}</strong>
                        {valueReadout?.state === "value" || valueReadout?.state === "values" ? ` produces ${valueReadout.text}` : " is the measured value."}
                        {draft.labels.length ? ` Broken down by ${draft.labels.map(({ name }) => name).join(", ")}.` : " No breakdowns yet."}
                      </AlertDescription>
                    </Alert>
                  ) : null}
                </div>
              ) : null}
            </div>
          ),
        },
        {
          id: "metric-shape",
          label: "Shape",
          title: extractionMode === "advanced" ? "Define the advanced extraction" : "How should people use it?",
          description: extractionMode === "advanced"
            ? "Configure arrays, expressions, filters, label scope, and timestamp behavior. Switch back to Basic or Expression at any time."
            : "Name the metric and confirm its few visible defaults. Advanced extraction stays available when the event needs it.",
          blocked: extractionBlocked ?? structuralErrors.name,
          content: (
            <div className="grid gap-4">
              <div className="grid max-w-2xl gap-4">
                <Field className="gap-1">
                  <FieldLabel htmlFor="metric-namespace" className="text-xs">Namespace</FieldLabel>
                  <Select
                    items={namespaces.map((item) => ({ value: item.id, label: item.name }))}
                    value={draft.namespaceId || null}
                    onValueChange={(value) => { if (value) setValue("namespaceId", value, { shouldDirty: true, shouldValidate: true }); }}
                  >
                    <SelectTrigger id="metric-namespace" size="sm" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{namespaces.map((item) => <SelectItem key={`namespace:${item.id}`} value={item.id}>{item.name}</SelectItem>)}</SelectContent>
                  </Select>
                  {definition && draft.namespaceId !== definition.namespaceId ? <FieldDescription className="text-status-warn-fg">Moving this metric to another namespace.</FieldDescription> : null}
                </Field>
                <Field data-invalid={Boolean(formErrors.name || structuralErrors.name) || undefined} className="gap-1">
                  <FieldLabel htmlFor="metric-name" className="text-xs">Metric name</FieldLabel>
                  <Input id="metric-name" {...register("name")} aria-invalid={Boolean(formErrors.name || structuralErrors.name)} autoCapitalize="none" spellCheck={false} className="font-mono" />
                  <FieldError>{formErrors.name?.message ?? structuralErrors.name}</FieldError>
                </Field>
                <Field className="gap-1.5">
                  <FieldTitle className="text-xs">Compare by</FieldTitle>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {draft.labels.length ? draft.labels.map((label, index) => (
                      <Button key={`${label.path}-${index}`} type="button" variant="secondary" size="xs" onClick={() => labels.remove(index)} aria-label={`Remove ${label.name} breakdown`}>
                        {label.name} ×
                      </Button>
                    )) : <span className="text-muted-foreground text-xs">No breakdowns</span>}
                    <Button type="button" variant="outline" size="xs" onClick={() => setGuidedStep(0)}>Choose from event</Button>
                  </div>
                  <FieldDescription className="text-xs">Use breakdowns only for categories you expect to compare.</FieldDescription>
                </Field>
                <Field data-invalid={Boolean(formErrors.granularitySeconds) || undefined} className="gap-1.5">
                  <FieldTitle className="text-xs">Group events into</FieldTitle>
                  <ToggleGroup
                    aria-label="Common rounding interval"
                    value={[draft.granularitySeconds]}
                    onValueChange={([next]) => { if (next) setValue("granularitySeconds", next, { shouldDirty: true, shouldValidate: true }); }}
                    size="sm"
                    variant="outline"
                    spacing={1}
                  >
                    <ToggleGroupItem value="5">5 seconds</ToggleGroupItem>
                    <ToggleGroupItem value="30">30 seconds</ToggleGroupItem>
                    <ToggleGroupItem value="60">1 minute</ToggleGroupItem>
                  </ToggleGroup>
                  <FieldDescription className="text-xs">30 seconds is the default. Custom intervals remain available below.</FieldDescription>
                </Field>
                <div className="grid gap-1 rounded-lg border bg-card px-3 py-2.5 text-xs">
                  <span><span className="text-muted-foreground">Value type</span> · <strong>{valueTypeBlocked ? "Choose in advanced settings" : valueType}</strong>{!valueTypeChosen && observedType ? " from this event" : ""}</span>
                  <span><span className="text-muted-foreground">Timestamp</span> · <strong>{draft.timestampSource === null ? inheritedTimestamp.summary : draft.timestampSource.kind === "wallClock" ? "Arrival time" : draft.timestampSource.path || "Event field not chosen"}</strong></span>
                </div>
                <Field className="gap-1">
                  <FieldLabel htmlFor="metric-description" className="text-xs">Description <span className="text-muted-foreground font-mono text-[10px] tracking-wide uppercase">optional</span></FieldLabel>
                  <Textarea id="metric-description" rows={2} {...register("description")} />
                </Field>
              </div>
              <CollapsibleSection label="Advanced extraction" forceOpen={extractionMode === "advanced"} className={extractionMode === "advanced" ? "order-first" : undefined}>
              <Field data-invalid={valueTypeBlocked || undefined} className="mb-3 gap-1">
                <FieldLabel htmlFor="metric-value-type" className="text-xs">Value type</FieldLabel>
                <Select items={[{ value: "numeric", label: "Numeric" }, { value: "string", label: "String" }]} value={valueTypeBlocked ? null : valueType} onValueChange={(value) => { if (value) chooseValueType(value as "numeric" | "string"); }}>
                  <SelectTrigger id="metric-value-type" size="sm" className="w-full"><SelectValue placeholder="Choose type" /></SelectTrigger>
                  <SelectContent><SelectItem value="numeric">Numeric</SelectItem><SelectItem value="string">String</SelectItem></SelectContent>
                </Select>
                <FieldDescription className="text-xs">Override the type inferred from the selected event only when the definition requires it.</FieldDescription>
                {valueTypeBlocked ? <FieldError>Choose Numeric or String.</FieldError> : null}
              </Field>
              <Split weight="wide-left">
                <Pane title="Extraction fields" pad>
                  <div className="grid gap-3.5">
                    <div className="grid justify-items-start gap-1">
                      <Button
                        variant="outline"
                        size="sm"
                        type="button"
                        aria-expanded={arrayMode}
                        aria-controls="row-source-controls"
                        disabled={!arrayMode && arrayPathDiscovery.paths.length === 0}
                        onClick={() => {
                          if (arrayMode) setOneValuePerEvent();
                          else chooseRowSource(arrayPathDiscovery.paths[0]!.path);
                        }}
                      >
                        {arrayMode ? "Use one value per event" : "For each item in an array…"}
                      </Button>
                      <p className="text-muted-foreground text-xs">Have an array? Extract one metric value from each item.</p>
                    </div>
                    <div
                      id="row-source-controls"
                      hidden={!arrayMode}
                      className="grid gap-2"
                      role="group"
                      aria-label="Array row source"
                    >
                      {arrayMode ? (
                        <>
                          <PathField
                            id="row-source-path"
                            label="For each item in"
                            value={draft.rowSource.kind === "array" ? draft.rowSource.path : ""}
                            onChange={chooseRowSource}
                            paths={arrayPathDiscovery.paths}
                            payload={eventJson}
                            placeholder="data"
                            error={rowSourcePathError ?? null}
                            invalid={Boolean(rowSourcePathError)}
                            hint="Choose an array of measurement objects from the event."
                            onRemove={setOneValuePerEvent}
                            removeLabel="Use one value per event"
                          />
                          <span role="status" aria-live="polite" aria-atomic="true" className="text-muted-foreground text-xs">
                            {rowSourceStatus}
                          </span>
                        </>
                      ) : null}
                    </div>
                  <PathField
                    id="value-path"
                    label={arrayMode ? "Value from each item" : "Value path"}
                    value={draft.valueExpression}
                    onChange={(value) => setValue("valueExpression", value, { shouldDirty: true, shouldValidate: true })}
                    paths={expressionPaths}
                    payload={eventJson}
                    mode="expression"
                    placeholder={arrayMode ? "item.value" : "payload.amount"}
                    hint={arrayMode ? "Use `item` for the current array item and `event` for the whole event." : undefined}
                    error={formErrors.valueExpression?.message ?? null}
                    invalid={Boolean(formErrors.valueExpression || valueDiagnostics.length)}
                    evaluation={valueReadout}
                    diagnostics={valueDiagnostics}
                    validationState={valueValidationState}
                    onFocus={() => setActivePathTarget(() => ({
                      label: arrayMode ? "Value from each item" : "Value path",
                      apply: (path) => setValue("valueExpression", path, { shouldDirty: true, shouldValidate: true }),
                    }))}
                  />
              {filterOpen || draft.filterExpression.trim() ? (
                <PathField
                  id="filter-expression"
                  label="Filter expression"
                  value={draft.filterExpression}
                  onChange={(value) => setValue("filterExpression", value, { shouldDirty: true, shouldValidate: true })}
                  paths={parsedPayload.paths}
                  payload={eventJson}
                  mode="expression"
                  placeholder="eventName == 'checkout'"
                  optional
                  invalid={Boolean(filterDiagnostics.length)}
                  evaluation={filterReadout}
                  diagnostics={filterDiagnostics}
                  validationState={filterValidationState}
                  onFocus={() => setActivePathTarget(() => ({
                    label: "Filter expression",
                    apply: (path) => setValue("filterExpression", path, { shouldDirty: true, shouldValidate: true }),
                  }))}
                  onRemove={() => {
                    setValue("filterExpression", "", { shouldDirty: true, shouldValidate: true });
                    setFilterOpen(false);
                  }}
                />
              ) : (
                <div className="grid justify-items-start gap-1">
                  <Button variant="outline" size="xs" type="button" onClick={() => setFilterOpen(true)}>Add filter</Button>
                  <p className="text-muted-foreground text-xs">Only extract this metric when the Zen condition evaluates to true for the selected event.</p>
                </div>
              )}
              {arrayMode ? <FieldDescription className="text-xs">Applied once to the whole event before values are extracted.</FieldDescription> : null}
              <Field data-invalid={Boolean(formErrors.granularitySeconds) || undefined} className="gap-1">
                <FieldLabel htmlFor="granularity-seconds" className="text-xs">Rounding interval</FieldLabel>
                <div className="flex flex-wrap items-center gap-2">
                  <InputGroup className="w-24 shrink-0">
                    <InputGroupInput id="granularity-seconds" className="font-mono" inputMode="numeric" {...register("granularitySeconds")} aria-invalid={Boolean(formErrors.granularitySeconds)} />
                    <InputGroupAddon align="inline-end"><InputGroupText>sec</InputGroupText></InputGroupAddon>
                  </InputGroup>
                  <span className="text-muted-foreground text-xs">Common:</span>
                  <Button variant="outline" size="xs" type="button" onClick={() => setValue("granularitySeconds", "5", { shouldDirty: true, shouldValidate: true })}>5 sec</Button>
                  <Button variant="outline" size="xs" type="button" onClick={() => setValue("granularitySeconds", "30", { shouldDirty: true, shouldValidate: true })}>30 sec</Button>
                  <Button variant="outline" size="xs" type="button" onClick={() => setValue("granularitySeconds", "60", { shouldDirty: true, shouldValidate: true })}>1 min</Button>
                </div>
                <FieldDescription className="text-xs">Events round down to this interval before storage.</FieldDescription>
                <FieldError>{formErrors.granularitySeconds?.message}</FieldError>
              </Field>
              <Field className="gap-1">
                <FieldTitle className="text-xs">Ordered breakdown labels</FieldTitle>
                <FieldDescription className="text-xs">Output names are unique; order is part of metric identity.</FieldDescription>
                {arrayMode ? <FieldDescription className="text-xs">Item labels can vary per value; event labels are copied to every value.</FieldDescription> : null}
                <div className="grid gap-3">
                  {labels.fields.map((labelField, index) => {
                    const label = draft.labels[index];
                    const labelSource = arrayMode ? label?.source ?? "item" : "event";
                    const labelPaths = labelSource === "item" ? itemLabelPaths : eventLabelPaths;
                    return (
                      <div className="grid gap-3 md:grid-cols-[minmax(0,2fr)_minmax(180px,1fr)_auto]" key={labelField.id}>
                        <PathField
                          id={`label-${index + 1}-path`}
                          label={`Label ${index + 1} ${labelSource} path`}
                          value={label?.path ?? ""}
                          onChange={(value) => setLabelPath(index, value)}
                          paths={labelPaths}
                          payload={labelSource === "item" ? "" : eventJson}
                          placeholder={labelSource === "item" ? "e.g. region" : "e.g. context.region"}
                          error={formErrors.labels?.[index]?.path?.message ?? null}
                          invalid={Boolean(formErrors.labels?.[index]?.path)}
                          onFocus={() => setActivePathTarget(() => ({
                            label: `Label ${index + 1} ${labelSource} path`,
                            apply: (path) => setLabelPath(index, path),
                          }))}
                        />
                        <div className="grid gap-2">
                          {arrayMode ? (
                            <Field className="gap-1">
                              <FieldLabel htmlFor={`label-${index + 1}-source`} className="text-xs">Read from</FieldLabel>
                              <Select
                                items={[{ value: "item", label: "Each item" }, { value: "event", label: "Event" }]}
                                value={labelSource}
                                onValueChange={(value) => {
                                  if (value) setValue(`labels.${index}.source`, value as "event" | "item", { shouldDirty: true, shouldValidate: true });
                                }}
                              >
                                <SelectTrigger id={`label-${index + 1}-source`} size="sm"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="item">Each item</SelectItem>
                                  <SelectItem value="event">Event</SelectItem>
                                </SelectContent>
                              </Select>
                            </Field>
                          ) : null}
                          <Field data-invalid={Boolean(formErrors.labels?.[index]?.name) || undefined} className="gap-1">
                            <FieldLabel htmlFor={`label-${index + 1}-name`} className="text-xs">Label {index + 1} display name</FieldLabel>
                            <Input id={`label-${index + 1}-name`} className="font-mono" aria-label={`Label ${index + 1} display name`} placeholder="Derived from path" {...register(`labels.${index}.name`)} />
                            <FieldError>{formErrors.labels?.[index]?.name?.message}</FieldError>
                          </Field>
                        </div>
                        <div className="flex items-center gap-1">
                          <Button variant="outline" size="xs" type="button" aria-label={`Move label ${index + 1} up`} disabled={index === 0} onClick={() => labels.move(index, index - 1)}>↑</Button>
                          <Button variant="outline" size="xs" type="button" aria-label={`Move label ${index + 1} down`} disabled={index === labels.fields.length - 1} onClick={() => labels.move(index, index + 1)}>↓</Button>
                          <Button variant="destructive" size="xs" type="button" aria-label={`Remove label ${index + 1}`} onClick={() => labels.remove(index)}>Remove</Button>
                        </div>
                      </div>
                    );
                  })}
                  <Button variant="outline" size="sm" type="button" className="w-fit" onClick={() => {
                    labels.append({ name: "", path: "", source: arrayMode ? "item" : "event" });
                  }}>Add label</Button>
                </div>
              </Field>
              <ToggleGroup
                aria-label="Timestamp source"
                value={[draft.timestampSource?.kind ?? "inherit"]}
                onValueChange={([next]) => {
                  if (!next) return;
                  setValue(
                    "timestampSource",
                    next === "inherit"
                      ? null
                      : next === "wallClock"
                        ? { kind: "wallClock" }
                        : { kind: "field", path: "", encoding: "iso8601", onFailure: "wallClockFallback" },
                    { shouldDirty: true, shouldValidate: true },
                  );
                }}
                size="sm"
                variant="outline"
                spacing={0}
              >
                <ToggleGroupItem value="inherit">Descriptor default</ToggleGroupItem>
                <ToggleGroupItem value="wallClock">Arrival time</ToggleGroupItem>
                <ToggleGroupItem value="field">Event field</ToggleGroupItem>
              </ToggleGroup>
              {arrayMode ? <FieldDescription className="text-xs">One timestamp and bucket are shared by every value from this event.</FieldDescription> : null}
              {draft.timestampSource === null ? (
                inheritedTimestamp.conflict ? (
                  <Alert variant="danger">
                    <AlertDescription>{inheritedTimestamp.conflict}</AlertDescription>
                  </Alert>
                ) : (
                  <FieldDescription>{inheritedTimestamp.summary}</FieldDescription>
                )
              ) : null}
              {(() => {
                const ts = draft.timestampSource;
                if (!ts || ts.kind !== "field") return null;
                return (
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
                    <PathField
                      id="timestamp-path"
                      label="Timestamp event path"
                      value={ts.path}
                      onChange={(value) => setValue("timestampSource", { ...ts, path: value }, { shouldDirty: true, shouldValidate: true })}
                      paths={parsedPayload.paths}
                      payload={eventJson}
                      placeholder="timestamp"
                      error={timestampPathError ?? null}
                      invalid={Boolean(timestampPathError)}
                      onFocus={() => setActivePathTarget(() => ({
                        label: "Timestamp event path",
                        apply: (path) => setValue("timestampSource", { ...ts, path }, { shouldDirty: true, shouldValidate: true }),
                      }))}
                    />
                    <Field className="gap-1">
                      <FieldLabel htmlFor="timestamp-encoding" className="text-xs">Timestamp encoding</FieldLabel>
                      <Select items={[{ value: "iso8601", label: "ISO 8601" }, { value: "epochSeconds", label: "Epoch seconds" }, { value: "epochMillis", label: "Epoch milliseconds" }]} value={ts.encoding} onValueChange={(value) => { if (value) setValue("timestampSource", { ...ts, encoding: value as "epochSeconds" | "epochMillis" | "iso8601" }, { shouldDirty: true, shouldValidate: true }); }}>
                        <SelectTrigger id="timestamp-encoding" size="sm"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value="iso8601">ISO 8601</SelectItem><SelectItem value="epochSeconds">Epoch seconds</SelectItem><SelectItem value="epochMillis">Epoch milliseconds</SelectItem></SelectContent>
                      </Select>
                    </Field>
                    <Field className="gap-1">
                      <FieldLabel htmlFor="timestamp-failure" className="text-xs">On parse failure</FieldLabel>
                      <Select items={[{ value: "wallClockFallback", label: "Use arrival time" }, { value: "rejectOutput", label: "Reject output" }]} value={ts.onFailure} onValueChange={(value) => { if (value) setValue("timestampSource", { ...ts, onFailure: value as "wallClockFallback" | "rejectOutput" }, { shouldDirty: true, shouldValidate: true }); }}>
                        <SelectTrigger id="timestamp-failure" size="sm"><SelectValue /></SelectTrigger>
                        <SelectContent><SelectItem value="wallClockFallback">Use arrival time</SelectItem><SelectItem value="rejectOutput">Reject output</SelectItem></SelectContent>
                      </Select>
                    </Field>
                  </div>
                );
              })()}
                  </div>
                </Pane>
                <Pane title="Grounding payload">
                  <PayloadView json={eventJson} label="Grounding event payload" />
                </Pane>
              </Split>
              </CollapsibleSection>
            </div>
          ),
        },
        {
          id: "metric-review",
          label: "Review",
          title: definition ? "Review and save this metric" : "Review and create this metric",
          description: "Confirm what one selected event produces. Collection begins only with future matching events.",
          blocked: reviewBlocked,
          content: (
            <div className="grid gap-4">
              {definition && isBreakingDefinitionEdit(definition, draft, descriptors) ? <Alert variant="warn"><AlertDescription><strong>New metric version required.</strong> Existing history remains on v{definition.version}.</AlertDescription></Alert> : null}
              <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] overflow-hidden rounded-lg border bg-card text-xs">
                <div className="grid gap-1 border-b p-3 sm:border-r sm:border-b-0"><span className="text-muted-foreground">Metric</span><strong className="font-mono">{draft.name}</strong></div>
                <div className="grid gap-1 border-b p-3 sm:border-r sm:border-b-0"><span className="text-muted-foreground">Measures</span><strong className="font-mono">{draft.valueExpression} · {valueType}</strong></div>
                <div className="grid gap-1 border-b p-3 sm:border-r sm:border-b-0"><span className="text-muted-foreground">Compares</span><strong>{draft.labels.length ? draft.labels.map(({ name }) => name).join(", ") : "One total"}</strong></div>
                <div className="grid gap-1 p-3"><span className="text-muted-foreground">Every</span><strong>{draft.granularitySeconds}s</strong></div>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox id="metric-enabled" aria-label="Enabled" checked={draft.enabled} onCheckedChange={(checked) => setValue("enabled", checked, { shouldDirty: true, shouldValidate: true })} />
                <span className="text-xs">Enabled — uncheck to save it disabled</span>
              </div>
              <CollapsibleSection label="Advanced: scheduling across descriptors">
                <div className="grid gap-2">
                  {descriptors.map((descriptor) => {
                    const descriptorIndex = draft.descriptors.findIndex(({ descriptorId }) => descriptorId === descriptor.id);
                    const checkboxId = `scheduled-descriptor-${descriptor.id}`;
                    return (
                      <div key={descriptor.id} className={`flex items-center gap-2${descriptor.enabled ? "" : " text-muted-foreground"}`}>
                        <Checkbox
                          id={checkboxId}
                          disabled={!descriptor.enabled}
                          checked={descriptorIndex >= 0}
                          onCheckedChange={(checked) => {
                            if (checked && descriptorIndex < 0) associations.append({ descriptorId: descriptor.id });
                            if (!checked && descriptorIndex >= 0) associations.remove(descriptorIndex);
                          }}
                        />
                        <Label htmlFor={checkboxId} className="text-xs">{descriptor.name}{descriptor.enabled ? "" : " (disabled)"}</Label>
                      </div>
                    );
                  })}
                  {formErrors.descriptors?.message ? <FieldError>{formErrors.descriptors.message}</FieldError> : null}
                </div>
              <Field className="gap-1">
                <FieldTitle className="text-xs">Scheduled for</FieldTitle>
                <KeyValueList>
                  {draft.descriptors.length ? draft.descriptors.map(({ descriptorId, keyBinding }) => (
                    <Fragment key={descriptorId}>
                      <dt>{descriptors.find(({ id }) => id === descriptorId)?.name ?? descriptorId}</dt>
                      <dd>{keyBinding?.length ? keyBindingLines(keyBinding).join(" · ") : "every value on this index"}</dd>
                    </Fragment>
                  )) : <><dt>Descriptors</dt><dd>none — this definition will not be evaluated</dd></>}
                </KeyValueList>
              </Field>
              </CollapsibleSection>
                <Pane
                  title="Extraction preview"
                  aside={(
                    <span className="flex items-center gap-1.5">
                      <Badge variant={previewPending ? "info" : previewEvidence.kind === "error" || previewStale ? "warn" : shownPreview ? "ok" : "off"}>
                        {previewPending ? "Checking" : previewEvidence.kind === "error" ? "Failed" : previewStale ? "Out of date" : shownPreview ? "Current" : "Waiting"}
                      </Badge>
                      <Button variant="outline" size="xs" type="button" disabled={previewPending || !previewReady} onClick={() => { runPreview(); }}>{previewPending ? "Previewing…" : "Refresh"}</Button>
                    </span>
                  )}
                  pad
                >
                  {shownPreview?.rowSource ? (
                    shownPreview.rowSource.kind === "event" ? (
                      <Alert role="status">
                        <AlertDescription className="grid gap-2">
                          <KeyValueList>
                            <dt>Filter</dt><dd>{shownPreview.filter.outcome}</dd>
                            <dt>Value</dt><dd>{shownScalarRow?.outcome === "emitted" ? `${shownScalarRow.value.value} (${shownScalarRow.value.type})` : shownScalarRow ? `${shownScalarRow.outcome === "missed" ? "Missed" : "Failed"} — ${shownScalarRow.failure.code}: ${shownScalarRow.failure.message}` : "—"}</dd>
                            <dt>Labels</dt><dd>{shownScalarRow?.outcome === "emitted" && shownScalarRow.labels.length ? shownScalarRow.labels.map(({ name, value }) => `${name}=${value}`).join(", ") : "none"}</dd>
                            <dt>Timestamp</dt><dd>{shownPreview.timestamp ? `${shownPreview.timestamp.resolvedUnixSeconds} via ${shownPreview.timestamp.source}` : "—"}</dd>
                            <dt>Bucket</dt><dd>{shownPreview.timestamp ? `${shownPreview.timestamp.bucketUnixSeconds} (${shownPreview.timestamp.granularitySeconds}s)` : "—"}</dd>
                          </KeyValueList>
                          {shownPreview.failure ? <Alert variant="danger"><AlertDescription><strong>{shownPreview.failure.code}:</strong> {shownPreview.failure.message}</AlertDescription></Alert> : null}
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <>
                        <div role="status" aria-live="polite" aria-atomic="true" className="mb-2 text-xs text-muted-foreground">
                          {shownPreview.summary.emitted} rows emitted · {shownPreview.summary.missed} missed · {shownPreview.summary.failed} failed
                          {shownPreview.truncated ? " · Showing the first 100 outcomes." : ""}
                          {!shownPreview.rowSource.candidates && shownPreview.filter.outcome === "passed" && !shownPreview.failure ? " · The array is empty." : ""}
                        </div>
                        {shownPreview.failure ? (
                          <Alert variant="danger"><AlertDescription><strong>{shownPreview.failure.code}:</strong> {shownPreview.failure.message}</AlertDescription></Alert>
                        ) : null}
                        <div className="max-w-full overflow-auto">
                          <Table aria-label="Extraction preview rows" className="text-xs">
                            <TableCaption>Extraction preview rows</TableCaption>
                            <TableHeader>
                              <TableRow>
                                <TableHead scope="col">#</TableHead>
                                <TableHead scope="col">Value</TableHead>
                                {draft.labels.map((label) => <TableHead scope="col" key={label.name}>{label.name}</TableHead>)}
                                <TableHead scope="col">Timestamp</TableHead>
                                <TableHead scope="col">Bucket</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {shownPreview.items.map((row, rowIndex) => (
                                <TableRow key={`${row.itemIndex ?? "event"}-${rowIndex}`}>
                                  <TableHead scope="row">{row.itemIndex === null ? 1 : row.itemIndex + 1}</TableHead>
                                  {row.outcome === "emitted" ? (
                                    <>
                                      <TableCell>{row.value.value}</TableCell>
                                      {draft.labels.map((label) => <TableCell key={label.name}>{row.labels.find(({ name }) => name === label.name)?.value ?? "—"}</TableCell>)}
                                      <TableCell>{shownPreview.timestamp ? `${shownPreview.timestamp.resolvedUnixSeconds} via ${shownPreview.timestamp.source}` : "—"}</TableCell>
                                      <TableCell>{shownPreview.timestamp?.bucketUnixSeconds ?? "—"}</TableCell>
                                    </>
                                  ) : (
                                    <TableCell colSpan={draft.labels.length + 3}>
                                      {row.outcome === "missed" ? "Missed" : "Failed"} — {row.failure.code}: {row.failure.message}
                                    </TableCell>
                                  )}
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </div>
                      </>
                    )
                  ) : <Alert role="status"><AlertDescription>{previewReady ? "Checking this selected event automatically…" : "Complete the event and extraction fields to preview this selected event."}</AlertDescription></Alert>}
                  {previewEvidence.kind === "error" ? (
                    <Alert variant="warn" role="alert"><AlertDescription>{previewEvidence.message} The last valid preview remains visible when one exists.</AlertDescription></Alert>
                  ) : null}
                  <CollapsibleSection label="Definition wire contract">
                    <KeyValueList>
                      <dt>Name</dt><dd>{draft.name}</dd>
                      <dt>Value</dt><dd>{draft.valueExpression}</dd>
                      <dt>Filter</dt><dd>{draft.filterExpression || "none"}</dd>
                      <dt>Extraction plan</dt>
                      <dd>
                        {arrayMode
                          ? `For each item in ${draft.rowSource.kind === "array" ? draft.rowSource.path : ""}, emit ${draft.valueExpression}; `
                          : `For each event, emit ${draft.valueExpression}; `}
                        {draft.labels.length
                          ? `${draft.labels.map((label) => {
                            const source = label.path === label.name
                              ? label.name
                              : `${label.path || "(path not set)"} as ${label.name}`;
                            return `${label.source === "item" ? "use item" : "copy event"} ${source}`;
                          }).join("; ")}.`
                          : "No labels."}
                        {shownPreview?.filter?.outcome === "passed" && hasSuccessfulValueReadout && !shownPreview.failure ? ` This sample emits ${shownPreview.summary?.emitted ?? 0} rows.` : ""}
                      </dd>
                      <dt>Descriptors</dt><dd>{draft.descriptors.map(({ descriptorId }) => descriptorId).join(", ") || "none"}</dd>
                      <dt>Bucket</dt><dd>{draft.granularitySeconds}s</dd>
                    </KeyValueList>
                  </CollapsibleSection>
                </Pane>
            </div>
          ),
        },
        ]}
        status={visibleMessage ?? eventBlocked ?? extractionBlocked ?? reviewBlocked ?? "Ready to save."}
        actions={(
          <Button size="sm" type="button" disabled={pending || Boolean(eventBlocked) || Boolean(extractionBlocked) || Boolean(reviewBlocked)} onClick={() => void save()}>
            {saveMutation.isPending ? "Saving…" : definition ? "Save metric" : "Create metric"}
          </Button>
        )}
      />
      {confirmationDialog}
    </View>
  );
}
