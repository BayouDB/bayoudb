"use client";
import { canMeasure, SIMPLE_VALUE_PATH, suggestedMetricName, type EventMetric } from "@/lib/ui/event-metric";
import { FieldPicker, fieldLimitNotice } from "./field-picker";
import { MeasurementWorkbench, type MeasurementMode } from "./measurement-workbench";
import { checkoutJson } from "@/lib/ui/checkout-example";
import { BackfillStatus } from "./backfill-status";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, CodeXml, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import { useFieldArray, useForm, useWatch } from "react-hook-form";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import Link from "next/link";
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
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { isKeySelector, type DefinitionDescriptor } from "@/lib/db/metadata-types";
import {
  timestampPoliciesEqual,
  timestampSourceFromColumns,
} from "@/lib/db/timestamps";
import {
  definitionDraftSchema,
  definitionPayload,
  isBreakingDefinitionEdit,
  keyBindingLines,
  nextLabelOutputName,
  type DefinitionDraftModel,
} from "@/lib/ui/authoring-model";
import { arraySourceExpression } from "@/lib/ui/array-source";
import {
  BROWSE_PATH_LIMIT,
  arraySourcePaths,
  payloadPaths,
  rankPaths,
  rowContextPaths,
  createPayloadLookup,
  type PayloadPath,
  type RowContextDiscovery,
} from "@/lib/ui/payload-paths";
import { parseDescriptorExamples } from "@/lib/ui/descriptor-examples";
import {
  metricExampleInScope,
  metricExpressionFields,
} from "@/lib/ui/metric-examples";
import { cn } from "@/lib/utils";
import { useConfirmationDialog } from "./confirmation-dialog";
import { useDebouncedValue, useZenReadout } from "./use-zen-readout";
import {
  api,
  metricBrowserUrl,
  type Definition,
  type Descriptor,
  type Namespace,
  type ZenDiagnostic,
} from "./api";
import { useFirstRun } from "./first-run-provider";
import { PathField, type ExpressionReadout } from "./path-field";
import { View, ViewHeader } from "./primitives";
import { AuthoringPanel, GuidedAuthoringWorkspace } from "./wizard";
import { DescriptorSampleDialog } from "./descriptor-sample-dialog";
import { MetricEventScope } from "./metric-event-scope";
import { useMetricMatchingExamples } from "./use-metric-matching-examples";
import { MetricTestExamples, useMetricExamples } from "./metric-test-examples";

const ZenExpressionEditor = dynamic(
  () =>
    import("./zen-expression-editor").then(
      (module) => module.ZenExpressionEditor,
    ),
  {
    loading: () => (
      <p className="text-muted-foreground text-xs" role="status">
        Loading expression editor…
      </p>
    ),
  },
);

type DefinitionMutationResponse = {
  value: {
    definitionId: string;
    breaking: boolean;
    version: number;
    metricId: string;
  };
  snapshotVersion: string;
};
const EVENT_ROW_SOURCE = { kind: "event" } as const;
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
  const encoding =
    definition.timestampEncoding === "epoch_seconds"
      ? "epochSeconds"
      : definition.timestampEncoding === "epoch_millis"
        ? "epochMillis"
        : "iso8601";
  const onFailure =
    definition.timestampFailurePolicy === "reject_output"
      ? "rejectOutput"
      : "wallClockFallback";
  return {
    namespaceId: definition.namespaceId,
    name: definition.name,
    description: definition.description ?? "",
    enabled: definition.enabled,
    descriptors: definition.descriptors.map(({ id, keyBinding }) => ({
      descriptorId: id,
      ...(keyBinding?.length
        ? { keyBinding: structuredClone(keyBinding) }
        : {}),
    })),
    valueExpression: definition.valueExpression,
    filterExpression: definition.filterExpression ?? "",
    valueType: definition.valueType,
    granularitySeconds: String(definition.granularitySeconds),
    rowSource: structuredClone(definition.rowSource),
    labels: structuredClone(definition.labels),
    // Reopening preserves inheritance rather than freezing today's descriptor
    // value into the draft, which would turn a no-op edit into an override.
    timestampSource:
      definition.timestampSource === "field"
        ? {
            kind: "field",
            path: definition.timestampPath ?? "",
            encoding,
            onFailure,
          }
        : definition.timestampSource === "wall_clock"
          ? { kind: "wallClock" }
          : null,
  };
}

/** The metric scalar type observed in the selected sample, if extractable. */
export function observedValueType(
  lookup: ReturnType<typeof createPayloadLookup>,
  expression: string,
  readout: ExpressionReadout | null,
  rowDiscovery?: RowContextDiscovery | null,
): DefinitionDraftModel["valueType"] | null {
  const local =
    rowDiscovery && expression.startsWith("item.")
      ? (rowDiscovery.itemPaths.find((path) => path.path === expression) ??
        null)
      : !rowDiscovery && expression.trim()
        ? lookup(expression)
        : null;
  const localKind =
    local && "found" in local
      ? local.found && (local.kind === "number" || local.kind === "string")
        ? local.kind
        : null
      : local &&
          local.sampleCount > 0 &&
          (local.successfulKind === "number" ||
            local.successfulKind === "string")
        ? local.successfulKind
        : null;
  const currentReadout = readout?.stale ? null : readout;
  const readoutKind =
    currentReadout?.state === "value"
      ? currentReadout.kind === "number" || currentReadout.kind === "string"
        ? currentReadout.kind
        : null
      : currentReadout?.state === "values" &&
          (currentReadout.kind === "number" || currentReadout.kind === "string") &&
          currentReadout.evaluated - currentReadout.missing - currentReadout.failed > 0
        ? currentReadout.kind
        : null;
  const kind = localKind ?? readoutKind;
  if (kind === "number") return "numeric";
  return kind === "string" ? "string" : null;
}

function CollapsibleSection({
  label,
  children,
  forceOpen = false,
  className,
}: {
  label: string;
  children: React.ReactNode;
  forceOpen?: boolean;
  className?: string;
}) {
  if (forceOpen) {
    return (
      <section className={cn("rounded-lg border bg-card text-xs", className)}>
        <div className="border-b bg-surface-raised px-3 py-2 font-medium text-foreground">
          {label}
        </div>
        <div className="px-3 py-2.5 text-muted-foreground">{children}</div>
      </section>
    );
  }
  return (
    <Collapsible className={cn("rounded-lg border bg-card text-xs", className)}>
      <CollapsibleTrigger className="group flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-muted-foreground hover:text-foreground">
        <ChevronRight
          className="size-3.5 transition-transform group-data-[panel-open]:rotate-90"
          aria-hidden="true"
        />
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t px-3 py-2.5 text-muted-foreground">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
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
  const scalar = useMemo(() => paths.filter(({ leaf }) => leaf), [paths]);
  const [query, setQuery] = useState("");
  const [focusedPath, setFocusedPath] = useState(selectedValue);
  const visible = useMemo(() => rankPaths(scalar, query, 40), [scalar, query]);
  const focused =
    visible.find(({ path }) => path === focusedPath) ??
    visible.find(({ path }) => path === selectedValue) ??
    visible[0] ??
    null;
  if (!scalar.length) return null;
  return (
    <section className="grid gap-2" aria-label="Observed payload fields">
      <div className="flex flex-wrap items-baseline gap-2">
        <FieldTitle className="text-xs">Fields in this event</FieldTitle>
        <span className="text-muted-foreground text-[11px]">
          Find a field, inspect it, then decide what it does.
        </span>
      </div>
      <InputGroup>
        <InputGroupAddon>
          <Search aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Find an event field"
          placeholder="Find a field or path…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>
            {visible.length} of {scalar.length}
          </InputGroupText>
        </InputGroupAddon>
      </InputGroup>
      <div className="grid overflow-hidden rounded-lg border bg-surface-inset sm:grid-cols-[minmax(0,1fr)_minmax(15rem,0.7fr)]">
        <div
          className="max-h-80 overflow-auto border-b sm:border-r sm:border-b-0"
          role="listbox"
          aria-label="Event fields"
        >
          {visible.length ? (
            visible.map((field) => {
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
                  <span
                    className="min-w-0"
                    style={{
                      paddingLeft: `${Math.max(0, field.depth - 1) * 12}px`,
                    }}
                  >
                    <code className="block truncate text-xs">{field.path}</code>
                    <span className="text-muted-foreground block truncate text-[11px]">
                      {field.preview}
                    </span>
                  </span>
                  <span className="flex items-center gap-1">
                    {measured ? <Badge variant="info">Value</Badge> : null}
                    {labeled ? <Badge variant="ok">Label</Badge> : null}
                    {!measured && !labeled ? (
                      <span className="text-muted-foreground font-mono text-[10px]">
                        {field.kind}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })
          ) : (
            <p className="text-muted-foreground p-4 text-xs">
              No fields match “{query}”.
            </p>
          )}
        </div>
        <div
          className="grid content-start gap-3 bg-surface-raised p-3"
          aria-live="polite"
        >
          {focused ? (
            <>
              <div className="grid gap-1">
                <span className="text-muted-foreground text-[10px] font-medium tracking-wide uppercase">
                  Selected field
                </span>
                <code className="break-all text-sm">{focused.path}</code>
                <span className="text-muted-foreground text-xs">
                  {focused.preview} · {focused.kind}
                </span>
              </div>
              <Button
                type="button"
                variant={
                  focused.path === selectedValue ? "secondary" : "default"
                }
                size="sm"
                aria-label={
                  focused.path === selectedValue
                    ? `${focused.path} is the measured value`
                    : `Measure ${focused.path}`
                }
                aria-pressed={focused.path === selectedValue}
                onClick={() => onUseValue(focused.path)}
              >
                {focused.path === selectedValue ? (
                  <Check aria-hidden="true" />
                ) : null}
                {focused.path === selectedValue
                  ? "Measured value"
                  : "Measure this field"}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={
                  selectedLabels.includes(focused.path)
                    ? `Remove ${focused.path} label`
                    : `Add ${focused.path} as label`
                }
                aria-pressed={selectedLabels.includes(focused.path)}
                onClick={() => onToggleLabel(focused.path)}
              >
                {selectedLabels.includes(focused.path)
                  ? "Remove label"
                  : "Add label"}
              </Button>
              <p className="text-muted-foreground text-[11px]">
                Labels let you group and compare series by values such as region
                or platform.
              </p>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export function MetricWizard({
  descriptors,
  namespaces,
  initialNamespaceId,
  initialAssociation,
  checkoutExample = false,
  startWithZen = false,
  canCreateDescriptor = false,
  quickStart,
  onCloseQuick,
  initialEventError,
  returnTo,
  definition,
  canReadSamples,
}: {
  descriptors: Descriptor[];
  namespaces: Namespace[];
  initialNamespaceId: string;
  initialAssociation?: DefinitionDescriptor;
  checkoutExample?: boolean;
  startWithZen?: boolean;
  canCreateDescriptor?: boolean;
  quickStart?: EventMetric;
  onCloseQuick?: () => void;
  initialEventError?: string;
  returnTo: string | null;
  definition?: Definition | null;
  canReadSamples: boolean;
}) {
  const router = useRouter(),
    journey = useFirstRun(),
    queryClient = useQueryClient();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const startExpression = quickStart?.mode === "count" ? "1" : quickStart?.field?.path ?? "";
  const defaultDraft = useMemo(
    () =>
      definition
        ? fromDefinition(definition)
        : {
            ...blankDraft(initialNamespaceId),
            ...(checkoutExample ? { name: "checkout_amount", valueExpression: "amount" } : {}),
            ...(quickStart ? {
              name: suggestedMetricName(quickStart.event, startExpression),
              valueExpression: startExpression,
              valueType: quickStart.field?.kind === "string" ? "string" as const : "numeric" as const,
            } : {}),
            descriptors: initialAssociation ? [initialAssociation] : [],
          },
    [definition, initialNamespaceId, initialAssociation, checkoutExample, quickStart, startExpression],
  );
  const form = useForm<DefinitionDraftModel>({
    resolver: zodResolver(definitionDraftSchema),
    mode: "onTouched",
    defaultValues: defaultDraft,
  });
  const { control, register, setValue, trigger } = form;
  const draft = useWatch({ control }) as DefinitionDraftModel;
  const labels = useFieldArray({ control, name: "labels" });
  const [enterPath, setEnterPath] = useState(false);
  const [step, setStep] = useState(definition || quickStart || startWithZen ? 1 : 0);
  const [backfillHours, setBackfillHours] = useState<number | null>(null);
  const archiveHours = Math.min(...draft.descriptors.map(association => descriptors.find(item => item.id === association.descriptorId)?.archiveRetentionHours ?? 0), 168);
  const [mode, setMode] = useState<MeasurementMode>(() =>
    startWithZen || quickStart?.mode === "expression" ? "expression" :
    defaultDraft.valueExpression === "1"
      ? "count"
      : SIMPLE_VALUE_PATH.test(defaultDraft.valueExpression) ||
          !defaultDraft.valueExpression
        ? "field"
        : "expression",
  );
  const initialArrayExpression = defaultDraft.rowSource.kind === "array" ? defaultDraft.rowSource.expression : "";
  const [arraySourceMode, setArraySourceMode] = useState<"field" | "expression">(
    !initialArrayExpression || SIMPLE_VALUE_PATH.test(initialArrayExpression) ? "field" : "expression",
  );
  const [savedArrayField, setSavedArrayField] = useState(SIMPLE_VALUE_PATH.test(initialArrayExpression) ? initialArrayExpression : "");
  const [savedArrayExpression, setSavedArrayExpression] = useState(initialArrayExpression);
  const [arraySourceTouched, setArraySourceTouched] = useState(false);
  const [valueTouched, setValueTouched] = useState(false);
  // An untouched Zen draft follows the first field. Once edited, each mode
  // remembers its own text, including an intentionally cleared expression.
  const [savedExpression, setSavedExpression] = useState<string | null>(
    mode === "expression" && defaultDraft.valueExpression ? defaultDraft.valueExpression : null,
  );
  const manualTypes = useRef<Partial<Record<MeasurementMode, DefinitionDraftModel["valueType"]>>>({});
  const [savedField, setSavedField] = useState(
    SIMPLE_VALUE_PATH.test(defaultDraft.valueExpression)
      ? defaultDraft.valueExpression
      : "",
  );
  const collection = useMetricMatchingExamples(
    draft.descriptors,
    descriptors,
    canReadSamples,
    quickStart ? [{ id: "selected", source: "Selected event", json: quickStart.json }] :
    checkoutExample ? [{ id: "checkout", source: "Checkout", json: checkoutJson }] : [],
  );
  const { examples, activeId } = collection;
  const [sampleDialog, setSampleDialog] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(
    Boolean(defaultDraft.filterExpression),
  );
  const inferredMeasurement = useRef<string | null>(null);
  const [valueTypeChosen, setValueTypeChosen] = useState(Boolean(definition));
  const eventJson =
    examples.find((example) => example.id === activeId)?.json ?? "";
  const parsedPayload = useMemo(() => payloadPaths(eventJson, BROWSE_PATH_LIMIT), [eventJson]);
  const lookup = useMemo(() => createPayloadLookup(eventJson), [eventJson]);
  const arrayMode = draft.rowSource.kind === "array";
  const arrayDiscovery = useMemo(
    () => arraySourcePaths(arrayMode ? eventJson : ""),
    [eventJson, arrayMode],
  );
  const rowContextPath = draft.rowSource.kind === "array" ? draft.rowSource.expression : null;
  const expressionFeedbackKey = useMemo(
    () => ({ activeId, eventJson, rowContextPath }),
    [activeId, eventJson, rowContextPath],
  );
  const eventFields = useMemo(
    () => metricExpressionFields(examples, activeId),
    [examples, activeId],
  );
  const validationInput = useMemo(
    () => ({
      valueExpression: draft.valueExpression,
      filterExpression: draft.filterExpression,
      rowSourceExpression: rowContextPath,
    }),
    [draft.valueExpression, draft.filterExpression, rowContextPath],
  );
  const debounced = useDebouncedValue(validationInput);
  const validation = useQuery({
    queryKey: ["control", "definitions", "validate", debounced],
    queryFn: ({ signal }) =>
      api<{ diagnostics: ZenDiagnostic[] }>(
        "/api/control/definitions/validate",
        { method: "POST", signal, body: JSON.stringify(debounced) },
      ),
    enabled: Boolean(debounced.valueExpression.trim() || debounced.rowSourceExpression !== null),
    retry: false,
  });
  const checking = debounced !== validationInput || validation.isFetching;
  const diagnostics = !checking ? (validation.data?.diagnostics ?? []) : [];
  const syntaxValid = Boolean(
    draft.valueExpression.trim() &&
      !checking &&
      validation.data &&
      !validation.error &&
      !diagnostics.length,
  );
  // Missing input still blocks progression, but choosing a mode is not a field interaction.
  const valueDiagnostics = diagnostics.filter((d) => d.section === "value" && (d.code !== "zen_expression_required" || valueTouched)),
    filterDiagnostics = diagnostics.filter((d) => d.section === "filter");
  const sourceDiagnostics = diagnostics.filter((d) => d.section === "rowSource" && (d.code !== "zen_expression_required" || arraySourceTouched));
  const sourceReadout = useZenReadout({
    lookup, expression: rowContextPath ?? "", eventJson,
    payloadError: parsedPayload.error, hasDiagnostics: sourceDiagnostics.length > 0,
    section: "rowSource", rowSource: EVENT_ROW_SOURCE,
  });
  const staticSource = rowContextPath && SIMPLE_VALUE_PATH.test(rowContextPath) ? rowContextPath : "";
  const computedDiscovery = sourceReadout?.state === "value" && !sourceReadout.stale ? sourceReadout.discovery : null;
  const localRowDiscovery = useMemo(() => rowContextPaths(arrayMode ? eventJson : "", staticSource), [arrayMode, eventJson, staticSource]);
  const rowDiscovery = staticSource ? localRowDiscovery : computedDiscovery ?? localRowDiscovery;
  const valueFields = useMemo(
    () => rowContextPath === null ? eventFields
      : metricExpressionFields(examples, activeId, rowContextPath, staticSource ? null : computedDiscovery),
    [examples, activeId, rowContextPath, staticSource, computedDiscovery, eventFields],
  );
  const eventPaths = useMemo(() => parsedPayload.paths.filter(field =>
    SIMPLE_VALUE_PATH.test(field.path) && !/^(true|false|null)(\.|$)/.test(field.path)), [parsedPayload.paths]);
  const activeValuePaths = useMemo(() => arrayMode ? valueFields.filter(field => field.observed) : eventPaths,
    [arrayMode, valueFields, eventPaths]);
  const measurementFields = useMemo(() => activeValuePaths.filter(canMeasure), [activeValuePaths]);
  const groupingFields = useMemo(() => (arrayMode ? activeValuePaths : parsedPayload.paths)
    .filter(field => field.leaf && field.kind !== "null"), [activeValuePaths, arrayMode, parsedPayload.paths]);
  const valueReadout = useZenReadout({
    lookup,
    expression: draft.valueExpression,
    eventJson,
    payloadError: parsedPayload.error,
    hasDiagnostics: valueDiagnostics.length > 0 || (arrayMode && diagnostics.some(d => d.section === "rowSource")),
    section: "value",
    rowSource: draft.rowSource,
    rowDiscovery,
  });
  const filterReadout = useZenReadout({
    lookup,
    expression: draft.filterExpression,
    eventJson,
    payloadError: parsedPayload.error,
    hasDiagnostics: filterDiagnostics.length > 0,
    section: "filter",
    rowSource: EVENT_ROW_SOURCE,
  });
  const observedType = observedValueType(
    lookup,
    draft.valueExpression,
    valueReadout,
    arrayMode ? rowDiscovery : null,
  );
  const measurementIdentity = JSON.stringify([
    draft.valueExpression,
    draft.rowSource,
  ]);
  useEffect(() => {
    if (
      !valueTypeChosen &&
      observedType &&
      inferredMeasurement.current !== measurementIdentity
    ) {
      inferredMeasurement.current = measurementIdentity;
      setValue("valueType", observedType);
    }
  }, [valueTypeChosen, observedType, measurementIdentity, setValue]);
  const selectedDescriptors = draft.descriptors
    .map((a) => descriptors.find((d) => d.id === a.descriptorId))
    .filter((d): d is Descriptor => Boolean(d));
  const policies = selectedDescriptors.map((d) =>
    timestampSourceFromColumns(d, `descriptor ${d.id}`),
  );
  const conflict =
    draft.timestampSource === null &&
    policies.some(
      (policy) => !timestampPoliciesEqual(policies[0] ?? null, policy),
    )
      ? "Selected descriptors have different event-time defaults. Choose a timestamp override below."
      : null;
  const time = draft.timestampSource ?? policies[0];
  const timeSummary = !time
    ? "Select a descriptor or timestamp override"
    : time.kind === "wallClock"
      ? "Arrival time"
      : `${time.path} · ${time.encoding}`;
  const issues = definitionDraftSchema.safeParse(draft);
  const structuralErrors = issues.success
    ? {}
    : Object.fromEntries(
        issues.error.issues.map((issue) => [
          issue.path.join("."),
          issue.message,
        ]),
      );
  const bindingError = draft.descriptors.some((a) =>
    a.keyBinding?.some((b) => !b.values.length),
  )
    ? "Choose values for every Specific values selection, or select Any value."
    : null;
  const eventsBlocked = !draft.descriptors.length
    ? "Choose a descriptor."
    : bindingError;
  const extractionError =
    Object.entries(structuralErrors).find(
      ([path]) => path !== "name" && !path.startsWith("descriptors"),
    )?.[1] ?? null;
  const measurementBlocked =
    conflict ??
    extractionError ??
    (checking
      ? "Checking expressions…"
      : validation.error
        ? "Expression validation is unavailable. Retry before continuing."
        : !syntaxValid
          ? "Resolve expression errors."
          : null);
  const previewsReady = !eventsBlocked && !measurementBlocked;
  const evidence = useMetricExamples(
    draft,
    examples,
    descriptors,
    previewsReady,
    refresh,
  );
  const testNow = () => setRefresh((value) => value + 1);
  const exampleResult =
    activeId && evidence.current ? evidence.results[activeId] : undefined;
  const reviewBlocked =
    eventsBlocked ?? measurementBlocked ?? structuralErrors.name ?? null;
  const canActivate =
    selectedDescriptors.some((d) => d.enabled) && examples.length > 0 &&
    (!quickStart || step === 2 || (exampleResult?.kind === "preview" &&
      exampleResult.value.summary.emitted > 0 && !exampleResult.value.summary.failed && !exampleResult.value.summary.missed));
  const update = <K extends keyof DefinitionDraftModel>(
    key: K,
    value: DefinitionDraftModel[K],
  ) =>
    setValue(key, value as never, { shouldDirty: true, shouldValidate: true });

  function changeArraySource(expression: string) {
    setArraySourceTouched(true);
    update("rowSource", { kind: "array", expression });
  }
  function changeValueExpression(expression: string) {
    setValueTouched(true);
    update("valueExpression", expression);
  }

  function switchMode(next: MeasurementMode) {
    if (next === mode) return;
    if (mode === "expression" && valueTouched) setSavedExpression(draft.valueExpression);
    if (mode === "field") setSavedField(draft.valueExpression);
    if (valueTypeChosen) manualTypes.current[mode] = draft.valueType;
    const value = next === "count" ? "1" : next === "field" ? savedField
      : savedExpression ?? (mode === "field" ? draft.valueExpression : savedField);
    if (quickStart && !form.getFieldState("name").isDirty) {
      setValue("name", suggestedMetricName(quickStart.event, next === "expression" ? "" : value));
    }
    setValueTouched(false);
    update("valueExpression", value);
    const chosenType = manualTypes.current[next];
    setValueTypeChosen(Boolean(chosenType));
    inferredMeasurement.current = null;
    update("valueType", next === "count" ? "numeric" : chosenType ?? draft.valueType);
    setMode(next);
  }
  function chooseField(path: string) {
    if (quickStart && !form.getFieldState("name").isDirty)
      setValue("name", suggestedMetricName(quickStart.event, path));
    changeValueExpression(path);
  }
  function addExamples(json: string[], source: string) {
    try {
      collection.add(json, source);
      setMessage(null);
      return true;
    } catch (cause) {
      setMessage(
        cause instanceof Error ? cause.message : "Could not use the examples.",
      );
      return false;
    }
  }
  function toggleLabel(path: string) {
    const source = arrayMode && path.startsWith("item.") ? "item" : "event";
    const relative = arrayMode ? path.replace(/^(item|event)\./, "") : path;
    const index = draft.labels.findIndex(
      (label) => label.source === source && label.path === relative,
    );
    if (index >= 0) {
      labels.remove(index);
      return;
    }
    const base = relative.split(".").at(-1) || "label";
    let name = base,
      suffix = 2;
    while (draft.labels.some((label) => label.name === name))
      name = `${base}_${suffix++}`;
    labels.append({ name, path: relative, source });
  }
  function changeRowSource(kind: "event" | "array") {
    if (kind === draft.rowSource.kind) return;
    if (
      kind === "event" &&
      draft.labels.some((label) => label.source === "item")
    ) {
      setMessage(
        "Remove item breakdowns or change their source to Event before switching to one measurement per event.",
      );
      return;
    }
    setArraySourceTouched(false);
    if (draft.rowSource.kind === "array") {
      if (arraySourceMode === "expression") setSavedArrayExpression(draft.rowSource.expression);
      else setSavedArrayField(draft.rowSource.expression);
    }
    update("rowSource", kind === "event" ? { kind } : {
      kind, expression: arraySourceMode === "expression" ? savedArrayExpression : savedArrayField,
    });
    setMessage(null);
  }
  function switchArraySourceMode() {
    if (draft.rowSource.kind !== "array") return;
    setArraySourceTouched(false);
    if (arraySourceMode === "field") {
      setSavedArrayField(draft.rowSource.expression);
      update("rowSource", { kind: "array", expression: savedArrayExpression || draft.rowSource.expression });
      setArraySourceMode("expression");
    } else {
      setSavedArrayExpression(draft.rowSource.expression);
      update("rowSource", { kind: "array", expression: savedArrayField });
      setArraySourceMode("field");
    }
  }
  const saveMutation = useMutation({
    mutationFn: (model: DefinitionDraftModel) =>
      api<DefinitionMutationResponse>(
        definition
          ? `/api/control/definitions/${definition.id}`
          : "/api/control/definitions",
        {
          method: definition ? "PATCH" : "POST",
          body: JSON.stringify({
            ...definitionPayload(model),
            ...(!definition ? { backfillHours: model.enabled ? backfillHours : null } : {}),
            ...(definition ? { revision: definition.revision } : {}),
          }),
        },
      ),
  });
  async function save(enabled: boolean) {
    setArraySourceTouched(true);
    setValueTouched(true);
    if (enabled && backfillHours !== null && backfillHours > archiveHours) {
      setMessage("Every selected descriptor must retain the requested backfill period.");
      return;
    }
    const model = { ...draft, enabled };
    if (
      !definitionDraftSchema.safeParse(model).success ||
      !syntaxValid ||
      eventsBlocked ||
      conflict ||
      (enabled && !canActivate)
    ) {
      await trigger();
      setMessage(
        "Resolve the highlighted fields, or save disabled when no examples are available.",
      );
      return;
    }
    if (
      definition &&
      isBreakingDefinitionEdit(definition, model, descriptors) &&
      !(await confirm({
        title: "Save this identity change as a new metric version?",
        description:
          "The old metric version and its history will be preserved.",
        confirmLabel: "Save new version",
      }))
    )
      return;
    try {
      const result = await saveMutation.mutateAsync(model);
      journey.mergeRequiredSnapshotVersion(result.snapshotVersion);
      const seedExample = [
        examples.find((example) => example.id === activeId),
        ...examples,
      ].find(
        (example) =>
          example &&
          metricExampleInScope(example.json, draft.descriptors, descriptors),
      );
      const seedAssociation = seedExample
        ? draft.descriptors.find((association) =>
            metricExampleInScope(seedExample.json, [association], descriptors),
          )
        : draft.descriptors[0];
      journey.setReceipt(null);
      journey.setSeed({
        eventJson: seedExample?.json ?? "",
        descriptorId: seedAssociation?.descriptorId ?? null,
        descriptorName:
          descriptors.find(
            (descriptor) => descriptor.id === seedAssociation?.descriptorId,
          )?.name ?? null,
        keyHash: null,
        requiredSnapshotVersion: result.snapshotVersion,
        metric: {
          namespaceId: draft.namespaceId,
          definitionId: result.value.definitionId,
          metricId: result.value.metricId,
          name: draft.name,
        },
        equation: null,
      });
      await queryClient.invalidateQueries({
        queryKey: ["control", "catalog", draft.namespaceId],
        exact: true,
      });
      await queryClient.invalidateQueries({
        queryKey: ["control", "namespaces"],
        exact: true,
      });
      router.replace(
        metricBrowserUrl({
          namespaceId: draft.namespaceId,
          kind: "all",
          selected: result.value.definitionId,
          notice: "metric-created",
        }),
      );
      router.refresh();
    } catch (cause) {
      setMessage(
        cause instanceof Error ? cause.message : "Could not save metric.",
      );
    }
  }
  function runtimeMessage(
    readout: ExpressionReadout | null,
    section: "value" | "filter" = "value",
  ) {
    if (readout?.stale) return null;
    if (
      readout?.state === "value" &&
      (section === "filter"
        ? readout.kind !== "boolean"
        : readout.kind !== "number" && readout.kind !== "string")
    )
      return `This expression returns ${readout.kind}. ${section === "filter" ? "An event filter must return true or false." : "A measurement must return a number or string."}`;
    if (readout?.state === "values" && (readout.missing || readout.failed))
      return `${readout.missing} items returned no value; ${readout.failed} items could not be evaluated as a number or string.`;
    if (readout?.state === "error") return readout.message;
    if (readout?.state === "missing")
      return "The expression returned no value for the selected example.";
    return null;
  }
  const examplePanel = (
    <MetricTestExamples
      measuring={step === 1}
      onTryZen={step === 1 && mode === "expression" && !arrayMode && !examples.length && !draft.descriptors.length && !draft.valueExpression.trim()
        ? () => { if (addExamples([checkoutJson], "Checkout example")) changeValueExpression("amount * 100"); }
        : undefined}
      examples={examples}
      activeId={activeId}
      onSelect={collection.select}
      onRemove={collection.remove}
      matching={collection.matching}
      onAdd={() => setSampleDialog(true)}
      {...evidence}
      onTest={testNow}
      ready={previewsReady}
    />
  );
  const recipe = (
    <>
      <span className="max-w-sm truncate">
        {draft.descriptors
          .map(
            (a) =>
              `${descriptors.find((d) => d.id === a.descriptorId)?.name ?? "Unavailable descriptor"}${a.keyBinding?.length ? ` (${keyBindingLines(a.keyBinding).join("; ")})` : ""}`,
          )
          .join(" or ") || "Choose events"}
      </span>
      <ChevronRight className="size-3" />
      <code className="min-w-0 max-w-80 truncate">
        {draft.valueExpression || "Define a measurement"}
      </code>
      {draft.labels.length ? (
        <span className="max-w-64 truncate">
          · by {draft.labels.map((l) => l.name || l.path).join(", ")}
        </span>
      ) : null}
    </>
  );
  const layout = (content: React.ReactNode) => (
    <div className="grid min-w-0 grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(15rem,1fr)] lg:has-[[data-editor-expanded=true]]:grid-cols-1">
      <AuthoringPanel
        title={["Source events", "Measurement", "Metric details"][step]!}
      >
        {step === 0 && initialEventError ? (
          <Alert variant="warn"><AlertDescription>{initialEventError}</AlertDescription></Alert>
        ) : null}
        {content}
      </AuthoringPanel>
      {examplePanel}
    </div>
  );
  const scopeSummary = (
    <div className="grid gap-2 text-xs">
      {draft.descriptors.map((association) => (
        <div key={association.descriptorId} className="grid gap-1">
          <strong>
            {descriptors.find((d) => d.id === association.descriptorId)?.name ??
              "Unavailable descriptor"}
          </strong>
          <span className="text-muted-foreground break-words">
            {association.keyBinding?.length
              ? keyBindingLines(association.keyBinding).join(" · ")
              : "Any values, including future values"}
          </span>
        </div>
      ))}
    </div>
  );

  const identityFields = (
    <>
      <Field>
        <FieldLabel htmlFor="metric-name">Metric name</FieldLabel>
        <Input
          id="metric-name"
          {...register("name")}
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={Boolean(form.formState.errors.name)}
          placeholder="login_latency"
        />
        <FieldError>{form.formState.errors.name?.message}</FieldError>
      </Field>
      <Field>
        <FieldLabel htmlFor="metric-namespace">Namespace</FieldLabel>
        <Select
          items={namespaces.map((n) => ({
            value: n.id,
            label: n.name,
          }))}
          value={draft.namespaceId}
          onValueChange={(value) => {
            if (value) update("namespaceId", value);
          }}
        >
          <SelectTrigger id="metric-namespace">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {namespaces.map((n) => (
              <SelectItem key={n.id} value={n.id}>
                {n.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {definition &&
        definition.namespaceId !== draft.namespaceId ? (
          <FieldDescription>
            Moving this metric to the selected namespace.
          </FieldDescription>
        ) : null}
      </Field>
    </>
  );
  const direct = Boolean(quickStart && step === 1);
  const saveActions = (
    <>
      {draft.enabled ? (
        <Button
          size="sm"
          variant="outline"
          className={direct ? "max-sm:hidden" : undefined}
          disabled={saveMutation.isPending || Boolean(reviewBlocked)}
          onClick={() => void save(false)}
        >
          Save disabled
        </Button>
      ) : null}
      <Button
        size="sm"
        disabled={
          saveMutation.isPending ||
          Boolean(reviewBlocked) ||
          (draft.enabled && !canActivate)
        }
        onClick={() => void save(draft.enabled)}
      >
        {saveMutation.isPending
          ? "Saving…"
          : draft.enabled
            ? definition
              ? "Save and collect"
              : "Create and start collecting"
            : "Save metric"}
      </Button>
    </>
  );
  const grouped = [...new Set(draft.labels.filter(label => label.path).map(label =>
    arrayMode ? `${label.source}.${label.path}` : label.path))];
  const showPicker = quickStart && !arrayMode && measurementFields.length > 0 && !enterPath;
  const goToZen = () => { switchMode("expression"); setStep(1); };
  return (
    <View hasToolbar={false}>
      <div className="min-w-0">
      <ViewHeader
        title={definition ? `Edit ${definition.name}` : "New metric"}
        caption={
          definition
            ? `v${definition.version}`
            : <span className="hidden sm:inline">Choose what to measure from each matching event.</span>
        }
        actions={<>
          {step === 0 && <Button variant="secondary" size="sm" onClick={goToZen}><CodeXml />Write Zen expression</Button>}
          {onCloseQuick ? <Button variant="outline" size="sm" onClick={onCloseQuick}>Back to events</Button> :
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              router.push(
                returnTo ??
                  metricBrowserUrl({
                    namespaceId: draft.namespaceId,
                    kind: "all",
                  }),
              )
            }
          >
            Back to metrics
          </Button>}
        </>}
      />
      {message ? (
        <Alert variant="warn">
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      ) : null}
      {definition ? <BackfillStatus definitionId={definition.id} /> : null}
      </div>
      <GuidedAuthoringWorkspace
        currentStep={step}
        onStepChange={setStep}
        recipe={step === 1 ? <>
          <span className="font-medium text-foreground">{draft.descriptors.length ? "From" : "Event scope"}</span>
          <span className="min-w-0 truncate">{draft.descriptors.map(a => {
            const descriptor = descriptors.find(d => d.id === a.descriptorId);
            return [descriptor?.name, ...keyBindingLines(a.keyBinding ?? [])].filter(Boolean).join(" · ");
          }).join(" or ") || "Not set"}</span>
          <Button size="xs" variant={eventsBlocked ? "secondary" : "outline"} onClick={() => setStep(0)}>
            {eventsBlocked ? "Choose events" : "Edit rules"}
          </Button>
        </> : recipe}
        status={message ?? (direct ? reviewBlocked ?? (!canActivate
          ? "Check the sample result or review before collecting."
          : "Ready to collect new events.") : undefined)}
        steps={[
          {
            id: "metric-events",
            label: "Events",
            title: "Which events feed this metric?",
            description: checkoutExample
              ? "This draft uses the checkout example. Review which events match, then see how the amount becomes a metric."
              : "Choose a descriptor, then narrow its indexed fields to specific values or allow any value.",
            blocked: eventsBlocked,
            content: layout(
              <>
                {draft.descriptors.length || descriptors.some(descriptor => descriptor.enabled) ? (
                  <MetricEventScope
                    descriptors={descriptors}
                    associations={draft.descriptors}
                    onChange={(value) => update("descriptors", value)}
                    canReadSamples={canReadSamples}
                  />
                ) : (
                  <div className="grid gap-3 text-sm">
                    <p>{canCreateDescriptor
                      ? "Create or enable a descriptor in a new tab. Then refresh the list here to keep working on this draft."
                      : "Ask an administrator to enable a descriptor. You can keep testing your expression in the meantime."}</p>
                    <div className="flex flex-wrap gap-2">
                      {canCreateDescriptor && <Link href={descriptors.length ? "/descriptors" : "/descriptors/new"}
                        target="_blank" rel="noopener" className={buttonVariants({ size: "sm" })}>
                        {descriptors.length ? "Open descriptors" : "New descriptor"}
                      </Link>}
                      <Button size="sm" variant="outline" onClick={() => router.refresh()}>Refresh descriptors</Button>
                    </div>
                  </div>
                )}
                {journey.availableExample ? (
                  <Alert>
                    <AlertDescription>
                      <div className="flex flex-wrap items-center gap-2">
                        <span>
                          A sent event is available as a test example.
                        </span>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            if (
                              addExamples(
                                parseDescriptorExamples(
                                  journey.availableExample!.json,
                                ),
                                "Sent event",
                              )
                            )
                              journey.dismissExample();
                          }}
                        >
                          Add sent example
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={journey.dismissExample}
                        >
                          Dismiss
                        </Button>
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : null}
              </>,
            ),
          },
          {
            id: "metric-measurement",
            label: "Measurement",
            title: "What should each event produce?",
            compact: true,
            blocked: eventsBlocked ? "Choose which events to collect before review." : measurementBlocked,
            actions: eventsBlocked ? <Button size="sm" onClick={() => setStep(0)}>Set up matching rules</Button> : direct ? <>
              <Button variant="outline" size="sm" disabled={Boolean(measurementBlocked)}
                onClick={() => setStep(2)}>Review options</Button>
              {saveActions}
            </> : undefined,
            content: (
              <MeasurementWorkbench
                mode={mode}
                onMode={switchMode}
                arrayMode={arrayMode}
                onSource={changeRowSource}
                onFilter={() => setFilterOpen(true)}
                examples={examplePanel}
                identity={direct ? identityFields : undefined}
                groupingFields={groupingFields}
                selected={grouped}
                onToggleLabel={toggleLabel}
                arraySource={
                  draft.rowSource.kind === "array" ? (
                    <div className="grid gap-3 rounded-md border bg-surface-inset p-3" aria-label="Array source configuration"
                      onBlur={(event) => {
                        if (event.target.matches('input, [contenteditable="true"]') && !event.currentTarget.contains(event.relatedTarget)) setArraySourceTouched(true);
                      }}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium">Array source</span>
                        <Button variant="ghost" size="xs" onClick={switchArraySourceMode}>
                          {arraySourceMode === "field" ? "Use an expression" : "Use an array field"}
                        </Button>
                      </div>
                      {arraySourceMode === "field" ? (
                        <PathField
                          id="row-source-field" label="Array field" mode="expression" evaluation={sourceReadout}
                          onSelectPath={(path) => changeArraySource(arraySourceExpression(path))}
                          value={draft.rowSource.expression}
                          onChange={changeArraySource}
                          paths={arrayDiscovery.paths} payload={eventJson} placeholder="results"
                          hint="Choose an array from the event, or use an expression to filter or transform its items."
                          diagnostics={sourceDiagnostics}
                        />
                      ) : (
                        <ZenExpressionEditor
                          id="metric-array-source-expression" label="Array-source expression"
                          value={draft.rowSource.expression}
                          onChange={changeArraySource}
                          fields={eventFields} insertFields={eventPaths} feedbackKey={expressionFeedbackKey}
                          diagnostics={sourceDiagnostics} checking={checking}
                          validationError={validation.error?.message}
                          context="Whole event · selects items before extraction"
                          expected="array" evaluation={sourceReadout}
                          hasExample={Boolean(eventJson)} onTest={testNow}
                        />
                      )}
                      <p className="text-muted-foreground text-xs">
                        {rowDiscovery.sourceState === "array" ? `${rowDiscovery.candidates} selected items in this example. ` : ""}
                        Each selected object becomes item; event still refers to the original event.
                      </p>
                    </div>
                  ) : null
                }
                filter={
                  filterOpen || draft.filterExpression ? (
                    <div className="grid gap-2 border-t pt-3">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-medium">Filter events</h3>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            update("filterExpression", "");
                            setFilterOpen(false);
                          }}
                        >
                          Remove filter
                        </Button>
                      </div>
                      <ZenExpressionEditor
                        id="metric-filter-expression"
                        label="Filter expression"
                        value={draft.filterExpression}
                        onChange={(value) => update("filterExpression", value)}
                        fields={eventFields}
                        insertFields={eventPaths}
                        feedbackKey={expressionFeedbackKey}
                        diagnostics={filterDiagnostics}
                        checking={checking}
                        validationError={validation.error?.message}
                        context="Whole event · before extracting items"
                        expected="boolean"
                        evaluation={filterReadout}
                        runtimeError={runtimeMessage(filterReadout, "filter")}
                        hasExample={Boolean(eventJson)}
                        onTest={testNow}
                      />
                    </div>
                  ) : null
                }
                measurement={
                  <>
                    {validation.error ? (
                      <Alert variant="warn">
                        <AlertDescription>
                          Syntax checking is unavailable.{" "}
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => void validation.refetch()}
                          >
                            Retry syntax check
                          </Button>
                        </AlertDescription>
                      </Alert>
                    ) : null}
                    {mode === "expression" ? (
                      <ZenExpressionEditor
                        id="metric-value-expression"
                        label="Value expression"
                        value={draft.valueExpression}
                        onChange={changeValueExpression}
                        fields={valueFields}
                        insertFields={activeValuePaths}
                        feedbackKey={expressionFeedbackKey}
                        diagnostics={valueDiagnostics}
                        checking={checking}
                        validationError={validation.error?.message}
                        context={
                          arrayMode
                            ? "Current item: item · whole event: event"
                            : "Each event · root-relative fields"
                        }
                        expected={draft.valueType === "numeric" ? "number" : "string"}
                        evaluation={valueReadout}
                        runtimeError={runtimeMessage(valueReadout)}
                        hasExample={Boolean(eventJson)}
                        onTest={testNow}
                      />
                    ) : mode === "count" ? (
                      <p className="text-muted-foreground text-xs">
                        Emits <code>1</code> for each{" "}
                        {arrayMode ? "array item" : "matching event"}. Sum the
                        values to count them.
                      </p>
                    ) : showPicker ? (
                      <div className="grid gap-2">
                        <div className="flex items-center justify-between gap-2">
                          <FieldTitle className="text-xs">Value field</FieldTitle>
                          <Button variant="ghost" size="xs" onClick={() => setEnterPath(true)}>Enter path</Button>
                        </div>
                        <FieldPicker paths={measurementFields} selected={[draft.valueExpression]} onChoose={chooseField} />
                        <span className="text-xs text-muted-foreground">Switch to Zen expression to calculate with this field.</span>
                      </div>
                    ) : (
                      <>
                        <PathField
                          id="metric-value-path"
                          label={arrayMode ? "Value from each item" : "Value field"}
                          value={draft.valueExpression}
                          onChange={changeValueExpression}
                          onSelectPath={chooseField}
                          diagnostics={valueDiagnostics}
                          invalid={valueDiagnostics.length > 0}
                          evaluation={valueReadout}
                          paths={valueFields}
                          payload={arrayMode ? "" : eventJson}
                          placeholder={arrayMode ? "item.amount" : "duration_ms"}
                          hint={
                            arrayMode
                              ? "Use item.field for the current item or event.field for the whole event."
                              : "Choose a field or enter a known path."
                          }
                        />
                        {enterPath && !arrayMode && measurementFields.length > 0 && (
                          <Button className="justify-self-start" size="xs" variant="outline" onClick={() => setEnterPath(false)}>Return to field picker</Button>
                        )}
                        <PayloadFieldBrowser
                          paths={activeValuePaths}
                          selectedValue={draft.valueExpression}
                          selectedLabels={draft.labels.map((l) =>
                            arrayMode ? `${l.source}.${l.path}` : l.path,
                          )}
                          onUseValue={chooseField}
                          onToggleLabel={toggleLabel}
                        />
                      </>
                    )}
                    {parsedPayload.limited && <FieldDescription>{fieldLimitNotice}</FieldDescription>}
                  </>
                }
                valueType={
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <Label htmlFor="metric-value-type" className="text-xs">
                      Collected value type
                    </Label>
                    <Select
                      items={[
                        { value: "numeric", label: "Numeric" },
                        { value: "string", label: "String" },
                      ]}
                      value={draft.valueType}
                      onValueChange={(value) => {
                        if (value) {
                          setValueTypeChosen(true);
                          update("valueType", value as "numeric" | "string");
                        }
                      }}
                    >
                      <SelectTrigger id="metric-value-type" size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="numeric">Numeric</SelectItem>
                        <SelectItem value="string">String</SelectItem>
                      </SelectContent>
                    </Select>
                    <span className="text-muted-foreground">{valueTypeChosen ? "Fixed" : observedType ? "Inferred from this sample" : "Automatic"}</span>
                    {valueTypeChosen && <Button size="xs" variant="ghost" onClick={() => {
                      delete manualTypes.current[mode];
                      inferredMeasurement.current = null;
                      setValueTypeChosen(false);
                    }}>Use automatic type</Button>}
                  </div>
                }
                labelEditor={
                  <CollapsibleSection
                    label="Label settings · names, paths and order"
                    forceOpen={!quickStart && draft.labels.length > 0}
                  >
                    <div className="grid gap-3">
                      {labels.fields.map((field, index) => {
                        const label = draft.labels[index] ?? field;
                        return (
                          <div
                            className="grid gap-2 border-b pb-3"
                            key={field.id}
                          >
                            <div className="grid gap-2 sm:grid-cols-2">
                              <Field>
                                <FieldLabel
                                  htmlFor={`label-name-${index}`}
                                  className="text-xs"
                                >
                                  Label {index + 1} name
                                </FieldLabel>
                                <Input
                                  id={`label-name-${index}`}
                                  {...register(`labels.${index}.name`)}
                                />
                              </Field>
                              <PathField
                                id={`label-path-${index}`}
                                label={`Label ${index + 1} path`}
                                value={label.path}
                                onChange={(path) => {
                                  const name = nextLabelOutputName(
                                    label.name,
                                    label.path,
                                    path,
                                  );
                                  setValue(`labels.${index}.path`, path);
                                  if (name !== null)
                                    setValue(`labels.${index}.name`, name);
                                }}
                                paths={
                                  label.source === "item"
                                    ? rowDiscovery.itemPaths.map((p) => ({
                                        ...p,
                                        path: p.relativePath,
                                      }))
                                    : parsedPayload.paths
                                }
                                payload={label.source === "item" ? "" : eventJson}
                              />
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              {arrayMode ? (
                                <ToggleGroup
                                  aria-label={`Label ${index + 1} source`}
                                  value={[label.source]}
                                  onValueChange={([source]) => {
                                    if (source)
                                      setValue(
                                        `labels.${index}.source`,
                                        source as "event" | "item",
                                      );
                                  }}
                                  size="sm"
                                  variant="outline"
                                  spacing={0}
                                >
                                  <ToggleGroupItem value="event">
                                    Event
                                  </ToggleGroupItem>
                                  <ToggleGroupItem value="item">
                                    Each item
                                  </ToggleGroupItem>
                                </ToggleGroup>
                              ) : null}
                              <Button
                                variant="ghost"
                                size="xs"
                                disabled={index === 0}
                                onClick={() => labels.move(index, index - 1)}
                              >
                                Move up
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                disabled={index === labels.fields.length - 1}
                                onClick={() => labels.move(index, index + 1)}
                              >
                                Move down
                              </Button>
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => labels.remove(index)}
                              >
                                Remove label {index + 1}
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                      <Button
                        className="w-fit"
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          labels.append({ name: "", path: "", source: "event" })
                        }
                      >
                        Add breakdown
                      </Button>
                      <p className="text-xs">
                        Use categories such as region or platform. Every
                        combination creates a separate series.
                      </p>
                    </div>
                  </CollapsibleSection>
                }
                timing={
                  <CollapsibleSection
                    label={`Time settings · ${draft.granularitySeconds}s buckets · ${timeSummary}`}
                    forceOpen={Boolean(conflict)}
                  >
                    <div className="grid gap-3">
                      <Field>
                        <FieldLabel htmlFor="metric-bucket" className="text-xs">
                          Storage bucket in seconds
                        </FieldLabel>
                        <Input
                          id="metric-bucket"
                          inputMode="numeric"
                          {...register("granularitySeconds")}
                        />
                        <div className="flex gap-2">
                          {["5", "30", "60"].map((value) => (
                            <Button
                              key={value}
                              size="xs"
                              variant="outline"
                              onClick={() => update("granularitySeconds", value)}
                            >
                              {value}s
                            </Button>
                          ))}
                        </div>
                      </Field>
                      {conflict ? (
                        <p role="alert" className="text-status-warn text-xs">
                          {conflict}
                        </p>
                      ) : null}
                      <ToggleGroup
                        aria-label="Timestamp source"
                        value={[draft.timestampSource?.kind ?? "inherit"]}
                        onValueChange={([kind]) => {
                          if (kind)
                            update(
                              "timestampSource",
                              kind === "inherit"
                                ? null
                                : kind === "wallClock"
                                  ? { kind: "wallClock" }
                                  : {
                                      kind: "field",
                                      path: "",
                                      encoding: "iso8601",
                                      onFailure: "wallClockFallback",
                                    },
                            );
                        }}
                        size="sm"
                        variant="outline"
                        spacing={0}
                      >
                        <ToggleGroupItem value="inherit">
                          Descriptor default
                        </ToggleGroupItem>
                        <ToggleGroupItem value="wallClock">
                          Arrival time
                        </ToggleGroupItem>
                        <ToggleGroupItem value="field">
                          Event field
                        </ToggleGroupItem>
                      </ToggleGroup>
                      {draft.timestampSource?.kind === "field"
                        ? (() => {
                            const time = draft.timestampSource;
                            return (
                              <>
                                <PathField
                                  id="timestamp-path"
                                  label="Timestamp event path"
                                  value={time.path}
                                  onChange={(path) =>
                                    update("timestampSource", { ...time, path })
                                  }
                                  paths={eventFields}
                                  payload={eventJson}
                                />
                                <Field>
                                  <FieldLabel className="text-xs">
                                    Timestamp encoding
                                  </FieldLabel>
                                  <Select
                                    items={[
                                      { value: "iso8601", label: "ISO 8601" },
                                      {
                                        value: "epochSeconds",
                                        label: "Epoch seconds",
                                      },
                                      {
                                        value: "epochMillis",
                                        label: "Epoch milliseconds",
                                      },
                                    ]}
                                    value={time.encoding}
                                    onValueChange={(encoding) => {
                                      if (encoding)
                                        update("timestampSource", {
                                          ...time,
                                          encoding:
                                            encoding as typeof time.encoding,
                                        });
                                    }}
                                  >
                                    <SelectTrigger
                                      aria-label="Timestamp encoding"
                                      size="sm"
                                    >
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectItem value="iso8601">
                                        ISO 8601
                                      </SelectItem>
                                      <SelectItem value="epochSeconds">
                                        Epoch seconds
                                      </SelectItem>
                                      <SelectItem value="epochMillis">
                                        Epoch milliseconds
                                      </SelectItem>
                                    </SelectContent>
                                  </Select>
                                </Field>
                                <ToggleGroup
                                  aria-label="Timestamp failure behavior"
                                  value={[time.onFailure]}
                                  onValueChange={([onFailure]) => {
                                    if (onFailure)
                                      update("timestampSource", {
                                        ...time,
                                        onFailure:
                                          onFailure as typeof time.onFailure,
                                      });
                                  }}
                                  size="sm"
                                  variant="outline"
                                  spacing={0}
                                >
                                  <ToggleGroupItem value="wallClockFallback">
                                    Use arrival time on failure
                                  </ToggleGroupItem>
                                  <ToggleGroupItem value="rejectOutput">
                                    Reject output on failure
                                  </ToggleGroupItem>
                                </ToggleGroup>
                              </>
                            );
                          })()
                        : null}
                    </div>
                  </CollapsibleSection>
                }
              />
            ),
          },
          {
            id: "metric-review",
            label: "Review",
            title: definition
              ? "Review and save this metric"
              : "Review collection",
            description:
              "Check the output and choose where to save it. Live collection starts with new events after activation.",
            blocked: reviewBlocked,
            content: layout(
              <>
                {definition &&
                isBreakingDefinitionEdit(definition, draft, descriptors) ? (
                  <Alert variant="warn">
                    <AlertDescription>
                      This changes metric identity. Saving creates a new version
                      and preserves existing history.
                    </AlertDescription>
                  </Alert>
                ) : null}
                {identityFields}
                <div className="grid gap-4 rounded-md border p-3">
                  <div className="grid gap-2">
                    <span className="text-muted-foreground text-xs">
                      Collect from
                    </span>
                    {scopeSummary}
                  </div>
                  <div className="grid gap-1 text-xs">
                    <span className="text-muted-foreground">Emit</span>
                    <code className="break-all">
                      {draft.valueExpression} · {draft.valueType}
                    </code>
                    <span>
                      {arrayMode
                        ? `For each item in ${draft.rowSource.kind === "array" ? draft.rowSource.expression : ""}`
                        : "For each matching event"}
                    </span>
                  </div>
                  {draft.filterExpression ? (
                    <div className="grid gap-1 text-xs">
                      <span className="text-muted-foreground">
                        Event filter
                      </span>
                      <code className="break-all">
                        {draft.filterExpression}
                      </code>
                    </div>
                  ) : null}
                  <div className="text-xs">
                    Break down by{" "}
                    {draft.labels
                      .map((l) => `${l.name} (${l.source}.${l.path})`)
                      .join(", ") || "no labels"}
                  </div>
                  <div className="text-xs">
                    Stored in {draft.granularitySeconds}-second buckets ·{" "}
                    {timeSummary}
                  </div>
                </div>
                {!definition && (archiveHours > 0 || backfillHours) ? <Field>
                  <FieldLabel htmlFor="metric-backfill">Backfill retained events</FieldLabel>
                  <Select items={[{ value: "0", label: "None" }, { value: "1", label: "Past hour" }, { value: "24", label: "Past day" }, { value: "168", label: "Past 7 days" }]} value={String(backfillHours ?? 0)} onValueChange={value => setBackfillHours(Number(value) || null)}>
                    <SelectTrigger id="metric-backfill"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="0">None</SelectItem>{[[1, "Past hour"], [24, "Past day"], [168, "Past 7 days"]].map(([hours, label]) => <SelectItem key={hours} value={String(hours)} disabled={!draft.descriptors.length || Number(hours) > archiveHours}>{label}</SelectItem>)}</SelectContent>
                  </Select>
                  <FieldDescription>Include archived events from before activation. Only enabled metrics can backfill.</FieldDescription>
                  {backfillHours && backfillHours > archiveHours ? <FieldError>The selected descriptors do not retain this much history.</FieldError> : null}
                </Field> : null}
                <CollapsibleSection label="Description · optional">
                  <Textarea
                    aria-label="Metric description"
                    {...register("description")}
                    rows={3}
                  />
                </CollapsibleSection>
                {!examples.length ? (
                  <Alert>
                    <AlertDescription>
                      Untested: no examples are available. You can save this
                      configuration disabled.
                    </AlertDescription>
                  </Alert>
                ) : null}
                {exampleResult?.kind === "preview" &&
                (exampleResult.value.summary.failed ||
                  exampleResult.value.summary.missed) ? (
                  <Alert variant="warn">
                    <AlertDescription>
                      Some test rows could not produce measurements. Review
                      their results before starting collection.
                    </AlertDescription>
                  </Alert>
                ) : null}
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="metric-enabled"
                    checked={draft.enabled}
                    onCheckedChange={(enabled) => update("enabled", enabled)}
                  />
                  <Label htmlFor="metric-enabled" className="text-xs">
                    {definition
                      ? "Keep collecting after saving"
                      : "Start collecting after creation"}
                  </Label>
                </div>
              </>,
            ),
          },
        ]}
        actions={saveActions}
      />
      {sampleDialog ? (
        <DescriptorSampleDialog
          initialTab="json"
          subject="metric"
          descriptorId={
            draft.descriptors.length === 1
              ? draft.descriptors[0]?.descriptorId
              : undefined
          }
          paths={
            selectedDescriptors[0]?.selectors
              .filter(isKeySelector)
              .map((s) => s.path) ?? []
          }
          canReadSamples={canReadSamples}
          onClose={() => setSampleDialog(false)}
          onAdd={addExamples}
        />
      ) : null}
      {confirmationDialog}
    </View>
  );
}
