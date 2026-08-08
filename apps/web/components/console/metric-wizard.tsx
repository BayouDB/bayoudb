"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { arraySourcePaths, MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT, payloadPaths, rowContextPaths, rowPathReadout, valueAtPath, type RowContextDiscovery } from "@/lib/ui/payload-paths";
import { previewSourceKey } from "@/lib/ui/sampling-model";
import { definitionDraftFromSuggestion, type SuggestionView } from "@/lib/ui/suggestion-model";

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
import { Pane, Split, Surface, Toolbar, View, ViewHeader } from "./primitives";
import { Wizard, WizardStepBody, type WizardStep } from "./wizard";

type CatalogPayloadResponse = Omit<CatalogPayload, "oversized"> | { oversized: { keyHash: string; encodedBytes: number } };
type StepId = "event" | "extraction" | "review";

type DefinitionMutationResponse = {
  value: { definitionId: string; breaking: boolean; version: number; metricId: string };
  snapshotVersion: string;
  suggestionTransition?: "accepted" | "unchanged";
};
const EMPTY_CATALOG: CatalogPage = { entries: [], facets: [], limit: 200, truncated: false };
const EVENT_ROW_SOURCE = { kind: "event" } as const;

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
  const debouncedInput = useDebouncedValue(liveInput, 300);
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

function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [delay, value]);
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

function CollapsibleSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Collapsible className="rounded-lg border bg-card text-xs">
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

function IndexValueDialog({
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
  onClose,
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
  onClose: () => void;
}) {
  const matches = descriptor.selectors.filter((selector) => !isKeySelector(selector));
  const concrete = keyPaths.length === 0 || keyPaths.every((path) => selection[path]?.length);
  const ready = Boolean(eventJson) && (entries.length === 0 || concrete);

  return (
    <Dialog open onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl" showCloseButton={false}>
        <DialogHeader>
          <div className="flex items-start justify-between gap-3">
            <div>
              <DialogTitle>{descriptor.name}</DialogTitle>
              <DialogDescription>Choose the indexed values this metric applies to. The matching retained payload loads automatically.</DialogDescription>
            </div>
            <Button variant="outline" size="sm" type="button" aria-label="Close index selection" onClick={onClose}>Close</Button>
          </div>
        </DialogHeader>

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
        ) : eventJson ? <PayloadView json={eventJson} label="Automatically loaded grounding payload" /> : null}

        <DialogFooter className="items-center sm:justify-between">
          <span className="text-muted-foreground mr-auto text-xs">{ready ? "Grounding payload ready." : "Choose a value for every key."}</span>
          <Button size="sm" type="button" disabled={!ready || loading} onClick={onClose}>Use this index</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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

  const [current, setCurrent] = useState<StepId>("event");
  const [sampleDescriptorId, setSampleDescriptorId] = useState(definition?.descriptors.find(({ enabled }) => enabled)?.id ?? definition?.descriptors[0]?.id ?? "");
  const [selectedKeyHash, setSelectedKeyHash] = useState<string | null>(null);
  const [source, setSource] = useState<"stored" | "pasted">("stored");
  const [fallbackJson, setFallbackJson] = useState("");
  const [instanceOpen, setInstanceOpen] = useState(false);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewInput, setPreviewInput] = useState("");
  const [message, setMessage] = useState<string | null>(initialSuggestionId ? "Opening suggestion as an editable draft…" : null);
  const [suggestionId, setSuggestionId] = useState<string | null>(initialSuggestionId ?? null);
  const [valueTypeChosen, setValueTypeChosen] = useState(Boolean(definition));
  const [valueTypeSource, setValueTypeSource] = useState(JSON.stringify(defaultDraft.rowSource));
  const [valueType, setValueType] = useState<DefinitionDraftModel["valueType"]>(defaultDraft.valueType);
  const [initializedCatalog, setInitializedCatalog] = useState<{ scope: string; updatedAt: number } | null>(null);
  const [appliedSuggestion, setAppliedSuggestion] = useState(false);
  const [filterOpen, setFilterOpen] = useState(Boolean(defaultDraft.filterExpression));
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
    refetchInterval: instanceOpen ? 1_000 : false,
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
    [arrayMode, draft.rowSource, eventJson],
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
      setValueType(suggested.draft.valueType);
      setValueTypeChosen(true);
      setSampleDescriptorId(suggested.draft.descriptors[0]?.descriptorId ?? "");
      setSuggestionId(suggested.suggestionId);
      setInstanceOpen(true);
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
  const debouncedValidationInput = useDebouncedValue(validationInput, 300);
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
  const shownPreview = previewInput === sourceKey ? preview : null;
  const shownScalarRow = shownPreview?.rowSource.kind === "event" ? shownPreview.items[0] : undefined;
  const rowSourceIdentity = JSON.stringify(draft.rowSource);
  if (valueTypeSource !== rowSourceIdentity) {
    setValueTypeSource(rowSourceIdentity);
    setValueTypeChosen(false);
    setPreview(null);
    setPreviewInput("");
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
    setInstanceOpen(Boolean(id));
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

  function setFallbackEvent(json: string) {
    setSource("pasted");
    setSelectedKeyHash(null);
    setFallbackJson(json);
  }

  const previewMutation = useMutation({
    mutationFn: ({ draft: model, event }: { draft: DefinitionDraftModel; event: string }) => api<PreviewResult>("/api/control/definitions/preview", {
      method: "POST",
      body: JSON.stringify({ draft: definitionPayload(model), eventJson: event }),
    }),
  });

  async function runPreview(): Promise<boolean> {
    const parsed = definitionDraftSchema.safeParse(draft);
    if (!parsed.success || zenState !== "valid" || diagnostics.length) {
      await trigger();
      setMessage("Resolve structural and Zen expression errors before previewing.");
      return false;
    }
    if (!eventJson || parsedPayload.error) {
      setMessage(parsedPayload.error ?? "Select a retained event instance before previewing.");
      return false;
    }
    setMessage(null);
    const input = sourceKey;
    try {
      const result = await previewMutation.mutateAsync({ draft, event: eventJson });
      setPreview(result);
      setPreviewInput(input);
      return !result.failure && result.filter.outcome !== "error";
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "Preview failed.");
      return false;
    }
  }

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
    if (breaking && !window.confirm("This edit changes metric identity. Save it as a new metric version and preserve the old history?")) return;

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
        }),
        metric: {
          namespaceId: draft.namespaceId,
          definitionId: result.value.definitionId,
          metricId: result.value.metricId,
          name: draft.name,
        },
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

  const pending = previewMutation.isPending || saveMutation.isPending;
  const eventBlocked = !sampleDescriptorId
    ? "Choose the descriptor/index this metric applies to."
    : catalogLoading || payloadLoading
      ? "Wait for the selected index payload to load."
      : !eventJson
        ? "Choose index values and load their retained payload."
        : parsedPayload.error;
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
  const steps: WizardStep[] = [
    { id: "event", label: "Event", blocked: eventBlocked },
    { id: "extraction", label: "Extraction", blocked: extractionBlocked },
    { id: "review", label: "Review & save", blocked: reviewBlocked },
  ];
  const stepIndex = steps.findIndex(({ id }) => id === current);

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
  function goNext() {
    const next = steps[stepIndex + 1];
    if (!next || steps[stepIndex]?.blocked) return;
    setCurrent(next.id as StepId);
  }

  const visibleMessage = message ?? validationQuery.error?.message ?? null;

  return (
    <View>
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
      <Toolbar>
        <Label htmlFor="metric-namespace">Namespace</Label>
        <Select
          items={namespaces.map((item) => ({ value: item.id, label: item.name }))}
          value={draft.namespaceId || null}
          onValueChange={(value) => {
            // A move starts only when the operator changes this control. It is a
            // catalog-only change, so nothing else in the draft is disturbed.
            if (value) setValue("namespaceId", value, { shouldDirty: true, shouldValidate: true });
          }}
        >
          <SelectTrigger id="metric-namespace" size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {namespaces.map((item) => (
              <SelectItem key={`namespace:${item.id}`} value={item.id}>{item.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {definition && draft.namespaceId !== definition.namespaceId ? (
          <Badge variant="warn">Moving to another namespace</Badge>
        ) : null}
        {definition && isBreakingDefinitionEdit(definition, draft, descriptors) ? <Badge variant="warn">New version required</Badge> : null}
        {suggestionId ? <Badge variant="info">Suggestion draft</Badge> : null}
        <span className="ml-auto" />
        {visibleMessage ? <span role="status">{visibleMessage}</span> : <span className="text-muted-foreground">Preview and commit use the same server-side Zen evaluator.</span>}
      </Toolbar>
      {instanceOpen && selectedDescriptor ? (
        <IndexValueDialog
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
          onClose={() => setInstanceOpen(false)}
        />
      ) : null}
      <Surface label="Metric authoring wizard">
        <Wizard
          steps={steps}
          current={current}
          onStep={(id) => setCurrent(id as StepId)}
          status={steps[stepIndex]?.blocked ?? (current === "review" ? "A successful preview will save this definition." : "Ready to continue.")}
          back={stepIndex > 0 ? <Button variant="outline" size="sm" type="button" onClick={() => setCurrent(steps[stepIndex - 1]!.id as StepId)}>Back</Button> : undefined}
          next={stepIndex < steps.length - 1 ? <Button size="sm" type="button" disabled={Boolean(steps[stepIndex]?.blocked)} onClick={goNext}>Continue</Button> : undefined}
          commit={current === "review" ? <Button size="sm" type="button" disabled={pending || Boolean(reviewBlocked)} onClick={() => void save()}>{saveMutation.isPending ? "Saving…" : definition ? "Save definition" : "Create definition"}</Button> : undefined}
        >
          {current === "event" ? (
            <WizardStepBody lede="Choose the descriptor and indexed values before looking at extraction fields.">
              <Field data-invalid={!sampleDescriptorId || undefined} className="gap-1">
                <FieldLabel htmlFor="sample-descriptor" className="text-xs">Descriptor / index</FieldLabel>
                <Select items={[{ value: null, label: "Choose a descriptor" }, ...descriptors.filter(({ enabled }) => enabled).map((descriptor) => ({ value: descriptor.id, label: descriptor.name }))]} value={sampleDescriptorId || null} onValueChange={(value) => chooseSampleDescriptor(value ?? "")}>
                  <SelectTrigger id="sample-descriptor" size="sm" className="w-full"><SelectValue placeholder="Choose a descriptor" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={null}>Choose a descriptor</SelectItem>
                    {descriptors.filter(({ enabled }) => enabled).map((descriptor) => <SelectItem key={`value:${descriptor.id}`} value={descriptor.id}>{descriptor.name}</SelectItem>)}
                  </SelectContent>
                </Select>
                <FieldDescription className="text-xs">Selecting a descriptor opens its key-value dialog and loads the matching retained payload.</FieldDescription>
                {!sampleDescriptorId && eventBlocked ? <FieldError>{eventBlocked}</FieldError> : null}
              </Field>
              {selectedDescriptor ? (
                <div className="grid gap-3">
                  <Field className="gap-1">
                    <FieldTitle className="text-xs">Selected index</FieldTitle>
                    <KeyValueList>
                      <dt>Descriptor</dt><dd>{selectedDescriptor.name}</dd>
                      {selectedDescriptor.selectors.filter((selector) => !isKeySelector(selector)).map((selector, index) => (
                        <Fragment key={`${selector.path}-${index}`}>
                          <dt>{selector.path}</dt><dd>matches {expectedText(selector)}</dd>
                        </Fragment>
                      ))}
                      {sampleKeyPaths.map((path) => (
                        <Fragment key={path}>
                          <dt>{path}</dt>
                          <dd>{bindingSelection[path]?.length
                            ? bindingSelection[path]!.map(keyValueText).join(" | ")
                            : "not selected"}</dd>
                        </Fragment>
                      ))}
                      <dt>Grounding payload</dt>
                      <dd>{eventJson ? "Loaded automatically" : catalogLoading || payloadLoading ? "Loading…" : "Not loaded"}</dd>
                    </KeyValueList>
                  </Field>
                  <Button variant="outline" size="sm" type="button" className="w-fit" onClick={() => setInstanceOpen(true)}>Change index values</Button>
                  <CollapsibleSection label="Payload privacy">
                    <p><strong>Unredacted payload.</strong> Viewing requires descriptor sample access. Payloads may contain sensitive fields.</p>
                  </CollapsibleSection>
                </div>
              ) : null}
            </WizardStepBody>
          ) : null}

          {current === "extraction" ? (
            <WizardStepBody full lede="Type paths from the selected payload; completion and live values keep extraction grounded.">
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
                    const index = labels.fields.length;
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
            </WizardStepBody>
          ) : null}

          {current === "review" ? (
            <WizardStepBody full lede="Name the metric, confirm its type, and save. Extraction preview is optional.">
              {definition && isBreakingDefinitionEdit(definition, draft, descriptors) ? <Alert variant="warn"><AlertDescription><strong>New metric version required.</strong> Existing history remains on v{definition.version}.</AlertDescription></Alert> : null}
              <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
                <Field data-invalid={Boolean(formErrors.name || structuralErrors.name) || undefined} className="gap-1">
                  <FieldLabel htmlFor="metric-name" className="text-xs">Metric name</FieldLabel>
                  <Input id="metric-name" {...register("name")} aria-invalid={Boolean(formErrors.name || structuralErrors.name)} autoCapitalize="none" spellCheck={false} className="font-mono" />
                  <FieldError>{formErrors.name?.message ?? structuralErrors.name}</FieldError>
                  <FieldDescription className="text-xs">Lowercase letters, digits, and single underscores; for example, checkout_request_duration.</FieldDescription>
                </Field>
                <Field data-invalid={valueTypeBlocked || undefined} className="gap-1">
                  <FieldLabel htmlFor="metric-value-type" className="text-xs">Value type</FieldLabel>
                  <Select items={[{ value: "numeric", label: "Numeric" }, { value: "string", label: "String" }]} value={valueTypeBlocked ? null : valueType} onValueChange={(value) => { if (value) chooseValueType(value as "numeric" | "string"); }}>
                    <SelectTrigger id="metric-value-type" size="sm"><SelectValue placeholder="Choose type" /></SelectTrigger>
                    <SelectContent><SelectItem value="numeric">Numeric</SelectItem><SelectItem value="string">String</SelectItem></SelectContent>
                  </Select>
                  <FieldDescription className="text-xs">{!valueTypeChosen && observedType
                    ? `Defaulted to the ${observedType} value extraction observed. Change it to override.`
                    : valueTypeBlocked
                      ? "Choose Numeric or String before saving this array extraction."
                      : "Confirm the type you observed during extraction."}</FieldDescription>
                  {valueTypeBlocked ? <FieldError>Choose Numeric or String.</FieldError> : null}
                </Field>
              </div>
              <Field className="gap-1">
                <FieldLabel htmlFor="metric-description" className="text-xs">Description <span className="text-muted-foreground font-mono text-[10px] tracking-wide uppercase">optional</span></FieldLabel>
                <Textarea id="metric-description" rows={2} {...register("description")} />
              </Field>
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
              </CollapsibleSection>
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
              <Split weight="wide-left">
                <Pane
                  title="Extraction preview"
                  aside={<Button variant="outline" size="xs" type="button" disabled={pending} onClick={() => void runPreview()}>{previewMutation.isPending ? "Previewing…" : "Run preview"}</Button>}
                  pad
                >
                  {shownPreview ? (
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
                  ) : <Alert role="status"><AlertDescription>Extraction preview is optional. Run it to inspect the selected event before saving.</AlertDescription></Alert>}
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
                        {shownPreview && hasSuccessfulValueReadout && shownPreview.filter.outcome === "passed" && !shownPreview.failure ? ` This sample emits ${shownPreview.summary.emitted} rows.` : ""}
                      </dd>
                      <dt>Descriptors</dt><dd>{draft.descriptors.map(({ descriptorId }) => descriptorId).join(", ") || "none"}</dd>
                      <dt>Bucket</dt><dd>{draft.granularitySeconds}s</dd>
                    </KeyValueList>
                  </CollapsibleSection>
                </Pane>
                <Pane title="Grounding payload">
                  <PayloadView json={eventJson} label="Grounding event payload" />
                </Pane>
              </Split>
            </WizardStepBody>
          ) : null}
        </Wizard>
      </Surface>
    </View>
  );
}
