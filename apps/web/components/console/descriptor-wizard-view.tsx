"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { useFieldArray, useForm, useWatch } from "react-hook-form";
import type { z } from "zod";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  isKeySelector,
  type DescriptorSelector,
  type TaggedScalar,
} from "@/lib/db/metadata-types";
import { isExactJsonNumber, parseExactJson } from "@/lib/recommendations/exact-json";
import {
  descriptorFormSchema,
  emptyTaggedScalar,
} from "@/lib/ui/authoring-model";
import { payloadPaths, type PayloadPath } from "@/lib/ui/payload-paths";
import {
  descriptorDraftFromSuggestion,
  type SuggestionView,
} from "@/lib/ui/suggestion-model";

import {
  api,
  catalogBase,
  decodePayload,
  type CatalogPage,
  type CatalogPayload,
  type Descriptor,
} from "./api";
import { AiConsentControl } from "./ai-consent-control";
import { DataTable } from "./data-table";
import { KeyCombinationPicker } from "./key-combination-picker";
import { PathField } from "./path-field";
import { PayloadView } from "./payload-view";
import { Toolbar, View, ViewHeader } from "./primitives";
import { Wizard, WizardStepBody, type WizardStep } from "./wizard";

type StepId = "source" | "identity" | "timestamp" | "retention" | "review";
type SelectorMode = "ignore" | "key" | "match";
type DescriptorForm = z.infer<typeof descriptorFormSchema>;
type MutationResponse = {
  value: { descriptorId: string; revision: number };
  snapshotVersion: string;
  suggestionTransition?: "accepted" | "unchanged";
};
type OversizedPayload = { oversized: { keyHash: string; encodedBytes: number } };
type SuggestionsResponse = { suggestions: SuggestionView[] };
type SaveOutcome =
  | {
    kind: "created";
    savedId: string;
    suggestionTransition: MutationResponse["suggestionTransition"];
  }
  | {
    kind: "updated";
    values: DescriptorForm;
    savedRevision: number;
    samplingWasEnabled: boolean;
  };

const DEFAULT_DESCRIPTOR_TTL_HOURS = 168;

function scalarAtPath(payload: string, path: string): TaggedScalar | null {
  let current: unknown;
  try {
    current = parseExactJson(payload);
  } catch {
    return null;
  }
  for (const segment of path.trim().split(".")) {
    if (
      !segment
      || current === null
      || typeof current !== "object"
      || Array.isArray(current)
      || isExactJsonNumber(current)
      || !Object.hasOwn(current as Record<string, unknown>, segment)
    ) return null;
    current = (current as Record<string, unknown>)[segment];
  }
  if (current === null) return { type: "null" };
  if (typeof current === "string") return { type: "string", value: current };
  if (typeof current === "boolean") return { type: "boolean", value: current };
  if (isExactJsonNumber(current)) return { type: "number", value: current.value };
  if (typeof current === "number" && Number.isFinite(current)) return { type: "number", value: String(current) };
  return null;
}

function scalarText(value: TaggedScalar): string {
  if (value.type === "null") return "null";
  if (value.type === "string") return JSON.stringify(value.value);
  return String(value.value);
}

function fieldErrorMessage(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("message" in error)) return undefined;
  return typeof error.message === "string" ? error.message : undefined;
}

function tableEmpty(title: string) {
  return (
    <Empty className="py-8">
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

/**
 * The form's domain policy as the database-shaped fields the cached
 * `Descriptor` carries, so the local row after a save matches what a refetch
 * would return instead of briefly disagreeing with the server.
 */
function descriptorTimestampFields(source: DescriptorForm["timestampSource"]): Pick<
  Descriptor,
  "timestampSource" | "timestampPath" | "timestampEncoding" | "timestampFailurePolicy"
> {
  if (source.kind === "wallClock") {
    return {
      timestampSource: "wall_clock",
      timestampPath: null,
      timestampEncoding: null,
      timestampFailurePolicy: null,
    };
  }
  return {
    timestampSource: "field",
    timestampPath: source.path,
    timestampEncoding: ({ epochSeconds: "epoch_seconds", epochMillis: "epoch_millis", iso8601: "iso8601" } as const)[source.encoding],
    timestampFailurePolicy: source.onFailure === "rejectOutput" ? "reject_output" : "wall_clock_fallback",
  };
}

function ScalarEditor({
  index,
  value,
  onChange,
  error,
}: {
  index: number;
  value: TaggedScalar;
  onChange: (value: TaggedScalar) => void;
  error?: string;
}) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
      <Field>
        <FieldLabel htmlFor={`selector-type-${index}`}>Expected type {index + 1}</FieldLabel>
        <Select items={[{ value: "string", label: "String" }, { value: "number", label: "Number" }, { value: "boolean", label: "Boolean" }, { value: "null", label: "Null" }]} value={value.type} onValueChange={(next) => { if (next) onChange(emptyTaggedScalar(next as TaggedScalar["type"])); }}>
          <SelectTrigger id={`selector-type-${index}`} size="sm"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="string">String</SelectItem>
            <SelectItem value="number">Number</SelectItem>
            <SelectItem value="boolean">Boolean</SelectItem>
            <SelectItem value="null">Null</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      {value.type === "null" ? (
        <Field>
          <FieldLabel>Expected value {index + 1}</FieldLabel>
          <code className="font-mono text-xs">null</code>
          <FieldDescription>Exact JSON null</FieldDescription>
        </Field>
      ) : value.type === "boolean" ? (
        <Field data-invalid={Boolean(error)}>
          <FieldLabel htmlFor={`selector-value-${index}`}>Expected value {index + 1}</FieldLabel>
          <Select items={[{ value: "true", label: "true" }, { value: "false", label: "false" }]} value={String(value.value)} onValueChange={(next) => { if (next) onChange({ type: "boolean", value: next === "true" }); }}>
            <SelectTrigger id={`selector-value-${index}`} size="sm" aria-invalid={Boolean(error)}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="true">true</SelectItem>
              <SelectItem value="false">false</SelectItem>
            </SelectContent>
          </Select>
          <FieldError>{error}</FieldError>
        </Field>
      ) : (
        <Field data-invalid={Boolean(error)}>
          <FieldLabel htmlFor={`selector-value-${index}`}>Expected value {index + 1}</FieldLabel>
          <Input
            id={`selector-value-${index}`}
            className="font-mono"
            aria-label={`Expected ${value.type} for selector ${index + 1}`}
            aria-invalid={Boolean(error)}
            value={value.value}
            placeholder={value.type === "number" ? "42.5" : "checkout"}
            onChange={(event) => onChange({ type: value.type, value: event.target.value })}
          />
          <FieldError>{error}</FieldError>
        </Field>
      )}
    </div>
  );
}

export function DescriptorWizardView({
  mode,
  initialDescriptor,
  initialSuggestion,
  initialKeyHash,
  canRead,
  canWrite,
  canReadSamples,
  canWriteSampling,
  canReadSuggestions,
  canWriteSuggestions,
  canWriteAi,
}: {
  mode: "create" | "edit";
  initialDescriptor?: Descriptor;
  initialSuggestion?: string;
  initialKeyHash?: string;
  canRead: boolean;
  canWrite: boolean;
  canReadSamples: boolean;
  canWriteSampling: boolean;
  canReadSuggestions: boolean;
  canWriteSuggestions: boolean;
  canWriteAi: boolean;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const editing = mode === "edit";
  const [descriptor, setDescriptor] = useState(initialDescriptor ?? null);
  const [current, setCurrent] = useState<StepId>(editing ? "identity" : "source");
  const [selectedKeyHash, setSelectedKeyHash] = useState<string | null>(initialKeyHash ?? null);
  const [fallbackJson, setFallbackJson] = useState("");
  const [fallbackActive, setFallbackActive] = useState(false);
  const [sourceFilters, setSourceFilters] = useState<Record<string, string[]>>({});
  const [suggestionId, setSuggestionId] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);

  const form = useForm<DescriptorForm>({
    resolver: zodResolver(descriptorFormSchema),
    mode: "onChange",
    defaultValues: {
      name: initialDescriptor?.name ?? "",
      selectors: initialDescriptor ? structuredClone(initialDescriptor.selectors) : [],
      // New descriptors preselect arrival time; an edit rehydrates whatever was
      // saved. Either way the request carries a complete, explicit policy.
      timestampSource: initialDescriptor?.timestampSource === "field"
        ? {
          kind: "field",
          path: initialDescriptor.timestampPath ?? "",
          encoding: ({ epoch_seconds: "epochSeconds", epoch_millis: "epochMillis", iso8601: "iso8601" } as const)[initialDescriptor.timestampEncoding ?? "iso8601"],
          onFailure: initialDescriptor.timestampFailurePolicy === "reject_output" ? "rejectOutput" : "wallClockFallback",
        }
        : { kind: "wallClock" },
      samplingEnabled: initialDescriptor?.samplingEnabled ?? false,
      ttlHours: String(initialDescriptor?.samplingTtlHours ?? DEFAULT_DESCRIPTOR_TTL_HOURS),
    },
  });
  const selectorArray = useFieldArray({ control: form.control, name: "selectors" });
  const name = useWatch({ control: form.control, name: "name" });
  const selectors = useWatch({ control: form.control, name: "selectors" });
  const samplingEnabled = useWatch({ control: form.control, name: "samplingEnabled" });
  const ttlHours = useWatch({ control: form.control, name: "ttlHours" });
  const timestampSource = useWatch({ control: form.control, name: "timestampSource" });

  useEffect(() => {
    void form.trigger();
  }, [form]);

  const sourceBase = editing && descriptor
    ? catalogBase({ kind: "descriptor", descriptorId: descriptor.id })
    : catalogBase({ kind: "unmatched" });

  const catalogQuery = useQuery({
    queryKey: ["control", "catalog", sourceBase, 200],
    queryFn: () => api<CatalogPage>(`${sourceBase}?limit=200`),
    enabled: !editing && canRead && canReadSamples && !initialSuggestion,
  });
  const catalog = catalogQuery.data ?? null;


  const selectedEntry = selectedKeyHash
    ? catalog?.entries.find(({ keyHash }) => keyHash === selectedKeyHash) ?? null
    : catalog?.entries.find(({ keyHash }) => keyHash === initialKeyHash) ?? catalog?.entries[0] ?? null;
  const payloadQuery = useQuery({
    queryKey: ["control", "catalog-payload", sourceBase, selectedEntry?.keyHash ?? ""],
    queryFn: () => api<CatalogPayload | OversizedPayload>(`${sourceBase}/${selectedEntry!.keyHash}`),
    enabled: Boolean(selectedEntry) && !fallbackActive,
  });
  const oversized = payloadQuery.data && "oversized" in payloadQuery.data
    ? payloadQuery.data.oversized
    : null;
  const catalogPayload = payloadQuery.data && !("oversized" in payloadQuery.data)
    ? decodePayload(payloadQuery.data)
    : "";

  const suggestionsQuery = useQuery({
    queryKey: ["control", "suggestions"],
    queryFn: () => api<SuggestionsResponse>("/api/control/suggestions"),
    enabled: !editing
      && Boolean(initialSuggestion)
      && canReadSuggestions
      && canWriteSuggestions,
  });

  const suggestionDraft = useMemo(() => {
    if (!initialSuggestion || !suggestionsQuery.data) return null;
    const suggestion = suggestionsQuery.data.suggestions.find(({ id }) => id === initialSuggestion);
    return suggestion ? descriptorDraftFromSuggestion(suggestion) : null;
  }, [initialSuggestion, suggestionsQuery.data]);

  useEffect(() => {
    if (editing || !suggestionDraft) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      form.reset({
        ...form.getValues(),
        name: suggestionDraft.draft.name,
        selectors: suggestionDraft.draft.selectors,
        timestampSource: suggestionDraft.draft.timestampSource,
      });
      void form.trigger();
      setSuggestionId(suggestionDraft.suggestionId);
      setMessage({
        tone: "warn",
        text: "Suggestion opened as an editable draft. Nothing is accepted until descriptor creation succeeds.",
      });
    });
    return () => {
      active = false;
    };
  }, [editing, form, suggestionDraft]);

  const sourcePayload = fallbackActive ? fallbackJson : catalogPayload;
  const sourceKind: "catalog" | "fallback" | "suggestion" | null = fallbackActive
    ? "fallback"
    : suggestionId
      ? "suggestion"
      : catalogPayload
        ? "catalog"
        : null;
  const pathsResult = useMemo(() => payloadPaths(sourcePayload), [sourcePayload]);
  const scalarPaths = useMemo(() => pathsResult.paths.filter(({ leaf }) => leaf), [pathsResult.paths]);

  const selectorErrors = form.formState.errors.selectors;
  const selectorsError = fieldErrorMessage(selectorErrors)
    ?? fieldErrorMessage((selectorErrors as { root?: unknown } | undefined)?.root);
  const selectorError = (index: number, key: "path" | "value") => {
    const row = (selectorErrors as unknown as Array<Record<string, unknown>> | undefined)?.[index];
    return fieldErrorMessage(row?.[key]);
  };
  const nameError = form.formState.errors.name?.message;
  const ttlError = form.formState.errors.ttlHours?.message;
  const nestedSelectorError = selectors
    .map((_, index) => selectorError(index, "path") ?? selectorError(index, "value"))
    .find(Boolean);

  const revalidate = useCallback(() => {
    void form.trigger();
  }, [form]);

  const selectorMode = useCallback((path: string): SelectorMode => {
    const selector = selectors.find((item) => item.path === path);
    if (!selector) return "ignore";
    return isKeySelector(selector) ? "key" : "match";
  }, [selectors]);

  const setGuidedMode = useCallback((path: string, selectorModeValue: SelectorMode) => {
    const remaining = selectors.filter((selector) => selector.path !== path);
    if (selectorModeValue === "ignore") {
      selectorArray.replace(remaining);
      revalidate();
      return;
    }
    if (selectorModeValue === "key") {
      selectorArray.replace([...remaining, { path }]);
      revalidate();
      return;
    }
    const expected = scalarAtPath(sourcePayload, path);
    if (expected) {
      selectorArray.replace([...remaining, { path, expected }]);
      revalidate();
    }
  }, [revalidate, selectorArray, selectors, sourcePayload]);

  function updateSelector(index: number, selector: DescriptorSelector) {
    form.setValue(`selectors.${index}`, selector, { shouldDirty: true, shouldValidate: true });
  }

  const sourceBlocked = !suggestionId && !sourcePayload
    ? "Choose an unclaimed event or provide fallback JSON."
    : pathsResult.error
      ? "Provide valid event JSON before continuing."
      : null;
  const identityBlocked = nameError ?? selectorsError ?? nestedSelectorError ?? null;
  const timestampPathError = (form.formState.errors.timestampSource as { path?: { message?: string } } | undefined)?.path?.message;
  const timestampBlocked = timestampPathError ?? null;
  const retentionBlocked = ttlError ?? null;
  const steps: WizardStep[] = [
    ...(!editing ? [{ id: "source", label: "Source", blocked: sourceBlocked } satisfies WizardStep] : []),
    { id: "identity", label: "Identity", blocked: identityBlocked },
    { id: "timestamp", label: "Timestamp", blocked: timestampBlocked },
    { id: "retention", label: "Retention", blocked: retentionBlocked },
    { id: "review", label: "Review", blocked: null },
  ];
  const stepIndex = steps.findIndex(({ id }) => id === current);
  const currentStep = steps[stepIndex] ?? steps[0]!;

  // Only source/path/encoding re-version inheriting metrics; a failure-policy
  // change continues every existing series, so warning about it would train
  // operators to dismiss the warning that matters.
  const proposedTimestampFields = descriptorTimestampFields(timestampSource);
  const timestampIdentityChanged = Boolean(descriptor) && (
    descriptor?.timestampSource !== proposedTimestampFields.timestampSource
    || descriptor?.timestampPath !== proposedTimestampFields.timestampPath
    || descriptor?.timestampEncoding !== proposedTimestampFields.timestampEncoding
  );
  const inheritingDefinitions = descriptor?.definitions.filter(({ inheritsTimestamp }) => inheritsTimestamp) ?? [];
  const inheritedVersionWarning = timestampIdentityChanged && inheritingDefinitions.length
    ? `Changing this default starts a new metric version for ${inheritingDefinitions.length} inheriting metric${inheritingDefinitions.length === 1 ? "" : "s"}: ${inheritingDefinitions.map(({ name }) => name).join(", ")}. Metrics with their own override are unaffected.`
    : null;

  const toggleMutation = useMutation({
    mutationFn: async (value: Descriptor) => {
      const result = await api<MutationResponse>(`/api/control/descriptors/${value.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !value.enabled, revision: value.revision }),
      });
      return { value, result };
    },
    onMutate: () => setMessage(null),
    onSuccess: ({ value, result }) => {
      setDescriptor({ ...value, enabled: !value.enabled, revision: result.value.revision });
      setMessage({ tone: "ok", text: `Descriptor ${value.enabled ? "disabled" : "enabled"}.` });
      void queryClient.invalidateQueries({ queryKey: ["control", "descriptors"] });
      router.refresh();
    },
    onError: (cause) => {
      setMessage({ tone: "danger", text: cause instanceof Error ? cause.message : "Could not update the descriptor." });
    },
  });

  function toggleEnabled() {
    if (!descriptor || !canWrite) return;
    if (
      descriptor.enabled
      && descriptor.definitions.length > 0
      && !window.confirm("Disable this descriptor? Enabled definitions must remain assigned to another active descriptor.")
    ) return;
    toggleMutation.mutate(descriptor);
  }

  const saveMutation = useMutation({
    mutationFn: async (values: DescriptorForm): Promise<SaveOutcome> => {
      let savedId = descriptor?.id ?? null;
      let savedRevision = descriptor?.revision ?? 0;
      let suggestionTransition: MutationResponse["suggestionTransition"];
      const samplingWasEnabled = descriptor?.samplingEnabled ?? false;
      try {
        if (descriptor && canWrite) {
          const result = await api<MutationResponse>(`/api/control/descriptors/${descriptor.id}`, {
            method: "PATCH",
            body: JSON.stringify({
              name: values.name,
              selectors: values.selectors,
              timestampSource: values.timestampSource,
              revision: descriptor.revision,
            }),
          });
          savedRevision = result.value.revision;
          setDescriptor({
            ...descriptor,
            ...descriptorTimestampFields(values.timestampSource),
            name: values.name,
            selectors: values.selectors,
            revision: savedRevision,
          });
        } else if (!descriptor) {
          const result = await api<MutationResponse>("/api/control/descriptors", {
            method: "POST",
            body: JSON.stringify({
              name: values.name,
              selectors: values.selectors,
              timestampSource: values.timestampSource,
              ...(suggestionId ? { suggestionId } : {}),
            }),
          });
          savedId = result.value.descriptorId;
          savedRevision = result.value.revision;
          suggestionTransition = result.suggestionTransition;
        }

        const samplingChanged = descriptor
          ? values.samplingEnabled !== descriptor.samplingEnabled
            || Number(values.ttlHours) !== descriptor.samplingTtlHours
          : values.samplingEnabled || Number(values.ttlHours) !== DEFAULT_DESCRIPTOR_TTL_HOURS;
        if (savedId && canWriteSampling && samplingChanged) {
          const sampling = await api<MutationResponse>(`/api/control/descriptors/${savedId}/sampling`, {
            method: "PATCH",
            body: JSON.stringify({
              enabled: values.samplingEnabled,
              ttlHours: Number(values.ttlHours),
              revision: savedRevision,
            }),
          });
          savedRevision = sampling.value.revision;
        }

        if (!descriptor && savedId) {
          return { kind: "created", savedId, suggestionTransition };
        }
        return { kind: "updated", values, savedRevision, samplingWasEnabled };
      } catch (cause) {
        const prefix = !descriptor && savedId ? "Descriptor created, but retention could not be saved. " : "";
        throw new Error(`${prefix}${cause instanceof Error ? cause.message : "Could not save the descriptor."}`);
      }
    },
    onMutate: () => setMessage(null),
    onSuccess: (outcome) => {
      void queryClient.invalidateQueries({ queryKey: ["control", "descriptors"] });
      if (outcome.kind === "created") {
        setCreatedId(outcome.savedId);
        if (suggestionId && outcome.suggestionTransition !== "accepted") {
          setMessage({
            tone: "warn",
            text: "Descriptor created, but the suggestion status was unchanged. Open the descriptor to review it.",
          });
          return;
        }
        // An accepted suggestion has nothing left to review on this page —
        // open the created descriptor directly. A plain create instead
        // leaves the "Open created descriptor" link for the operator to
        // follow explicitly.
        if (suggestionId) {
          void queryClient.invalidateQueries({ queryKey: ["control", "suggestions"] });
          router.push(`/descriptors/${outcome.savedId}`);
          router.refresh();
        }
        return;
      }

      setDescriptor((value) => value ? {
        ...value,
        ...(canWrite ? { name: outcome.values.name, selectors: outcome.values.selectors } : {}),
        samplingEnabled: outcome.values.samplingEnabled,
        samplingTtlHours: Number(outcome.values.ttlHours),
        revision: outcome.savedRevision,
      } : value);
      setMessage({
        tone: "ok",
        text: outcome.samplingWasEnabled && !outcome.values.samplingEnabled
          ? "Sampling disabled; retained rows were not purged."
          : canWrite ? "Descriptor and retention settings saved." : "Retention settings saved.",
      });
      router.refresh();
    },
    onError: (cause) => {
      setMessage({
        tone: "danger",
        text: cause instanceof Error ? cause.message : "Could not save the descriptor.",
      });
    },
  });

  const guidedColumns = useMemo<ColumnDef<PayloadPath, unknown>[]>(() => [
    {
      id: "observed-field",
      accessorFn: (path) => path.path,
      header: "Observed field",
      cell: ({ row }) => <code className="font-mono">{row.original.path}</code>,
    },
    {
      id: "sample-value",
      accessorFn: (path) => path.preview,
      header: "Sample value",
      cell: ({ row }) => <code className="font-mono">{row.original.preview}</code>,
    },
    {
      id: "identity",
      header: "Identity",
      enableSorting: false,
      cell: ({ row }) => {
        const path = row.original;
        return (
          <ToggleGroup
            aria-label={`Selector mode for ${path.path}`}
            value={[selectorMode(path.path)]}
            onValueChange={([next]) => next && setGuidedMode(path.path, next as SelectorMode)}
            disabled={!canWrite}
            size="sm"
            variant="outline"
            spacing={0}
          >
            <ToggleGroupItem value="ignore">Ignore</ToggleGroupItem>
            <ToggleGroupItem value="key">Key</ToggleGroupItem>
            <ToggleGroupItem value="match" disabled={scalarAtPath(sourcePayload, path.path) === null}>
              Match
            </ToggleGroupItem>
          </ToggleGroup>
        );
      },
      meta: { actions: true },
    },
  ], [canWrite, selectorMode, setGuidedMode, sourcePayload]);

  const reviewColumns = useMemo<ColumnDef<{ selector: DescriptorSelector; index: number }, unknown>[]>(() => [
    {
      id: "order",
      accessorFn: ({ index }) => index,
      header: "Order",
      cell: ({ row }) => row.original.index + 1,
      meta: { numeric: true },
    },
    {
      id: "path",
      accessorFn: ({ selector }) => selector.path,
      header: "Path",
      cell: ({ row }) => <code className="font-mono">{row.original.selector.path}</code>,
    },
    {
      id: "mode",
      accessorFn: ({ selector }) => isKeySelector(selector) ? "key" : "match",
      header: "Mode",
      cell: ({ row }) => isKeySelector(row.original.selector)
        ? <Badge variant="info">key · any scalar</Badge>
        : <Badge>match · exact</Badge>,
    },
    {
      id: "expected",
      accessorFn: ({ selector }) => selector.expected ? scalarText(selector.expected) : "",
      header: "Expected",
      cell: ({ row }) => row.original.selector.expected
        ? <code className="font-mono">{scalarText(row.original.selector.expected)}</code>
        : <span className="text-muted-foreground">any scalar</span>,
    },
  ], []);

  if ((!editing && !canWrite) || (editing && !canRead)) {
    return (
      <View>
        <ViewHeader title={editing ? "Descriptor" : "New descriptor"} />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <WizardStepBody>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Descriptor authoring is unavailable</EmptyTitle>
              <EmptyDescription>
                This session is missing {editing ? "descriptors:read" : "descriptors:write"}.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Link className={buttonVariants({ variant: "outline", size: "sm" })} href="/descriptors">
                Back to descriptors
              </Link>
            </EmptyContent>
          </Empty>
        </WizardStepBody>
      </View>
    );
  }

  const pending = toggleMutation.isPending || saveMutation.isPending;
  const queryMessage = initialSuggestion && (!canReadSuggestions || !canWriteSuggestions)
    ? "Opening this suggestion requires suggestions:read and suggestions:write."
    : initialSuggestion && suggestionsQuery.data && !suggestionDraft
      ? "The descriptor suggestion is unavailable or no longer pending."
      : catalogQuery.error
        ? catalogQuery.error.message
        : payloadQuery.error
          ? payloadQuery.error.message
          : suggestionsQuery.error
            ? suggestionsQuery.error.message
            : null;

  const submit = form.handleSubmit(
    (values) => {
      if (
        descriptor?.samplingEnabled
        && !values.samplingEnabled
        && !window.confirm("Disable sampling? Future events will not be retained. Existing samples remain available until their original expiry.")
      ) return;
      saveMutation.mutate(values);
    },
    (errors) => {
      const first = fieldErrorMessage(errors.name)
        ?? fieldErrorMessage(errors.selectors)
        ?? fieldErrorMessage((errors.selectors as { root?: unknown } | undefined)?.root)
        ?? selectors.map((_, index) => selectorError(index, "path") ?? selectorError(index, "value")).find(Boolean)
        ?? fieldErrorMessage(errors.ttlHours)
        ?? "Review the descriptor.";
      setMessage({ tone: "danger", text: first });
    },
  );

  return (
    <View>
      <ViewHeader
        title={descriptor ? descriptor.name : "New descriptor"}
        caption={descriptor ? `revision ${descriptor.revision} · ${descriptor.enabled ? "active" : "disabled"}` : "claim an observed event identity"}
        actions={
          <>
            <Link className={buttonVariants({ variant: "outline", size: "sm" })} href="/descriptors">
              Back to descriptors
            </Link>
            {descriptor && canWrite ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                aria-label={`${descriptor.enabled ? "Disable" : "Enable"} descriptor ${descriptor.name}`}
                onClick={toggleEnabled}
              >
                {descriptor.enabled ? "Disable" : "Enable"}
              </Button>
            ) : null}
          </>
        }
      />
      <Toolbar>
        <Badge variant={editing ? "info" : "ok"}>{editing ? "Edit" : "Create"}</Badge>
        <span className="text-muted-foreground">Source</span>
        <span>{editing ? "matched catalog" : "unclaimed catalog"}</span>
        {selectedEntry ? <code className="font-mono">{selectedEntry.keyHash}</code> : null}
        <span className="ml-auto" />
        <span className="text-muted-foreground">Selectors</span>
        <span className="font-mono tabular-nums">{selectors.length}</span>
      </Toolbar>
      <Wizard
        steps={steps}
        current={current}
        onStep={(id) => setCurrent(id as StepId)}
        status={message
          ? <span className={message.tone === "danger" ? "text-destructive" : undefined}>{message.text}</span>
          : currentStep.blocked ?? (current === "review" && (canWrite || canWriteSampling)
            ? "Commit the descriptor and its retention policy."
            : undefined)}
        back={stepIndex > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setCurrent(steps[stepIndex - 1]!.id as StepId)}
          >
            Back
          </Button>
        ) : undefined}
        next={stepIndex < steps.length - 1 ? (
          <Button
            type="button"
            size="sm"
            disabled={Boolean(currentStep.blocked)}
            onClick={() => setCurrent(steps[stepIndex + 1]!.id as StepId)}
          >
            Continue
          </Button>
        ) : undefined}
        commit={current !== "review" ? undefined : createdId ? (
          <Link className={buttonVariants({ size: "sm" })} href={`/descriptors/${createdId}`}>
            Open created descriptor
          </Link>
        ) : canWrite || (descriptor && canWriteSampling) ? (
          <Button
            type="button"
            size="sm"
            disabled={pending || Boolean(identityBlocked) || Boolean(ttlError)}
            onClick={() => void submit()}
          >
            {pending ? "Saving…" : descriptor ? canWrite ? "Save descriptor" : "Save retention" : "Create descriptor"}
          </Button>
        ) : undefined}
      >
        {current === "source" ? (
          <WizardStepBody
            full
            lede={editing
              ? "Choose a retained matched event to check selector values while editing."
              : "Start from a real unclaimed event shape, then decide what identifies it."}
          >
            {message ? (
              <Alert variant={message.tone}>
                <AlertDescription>{message.text}</AlertDescription>
              </Alert>
            ) : queryMessage ? (
              <Alert variant="danger">
                <AlertDescription>{queryMessage}</AlertDescription>
              </Alert>
            ) : null}
            {catalogQuery.isLoading && !catalog ? (
              <Spinner aria-label="Loading event samples" />
            ) : null}
            {catalog && catalog.entries.length > 0 ? (
              <KeyCombinationPicker
                facets={catalog.facets}
                entries={catalog.entries}
                selectedKeyHash={selectedEntry?.keyHash ?? null}
                onSelect={(entry) => {
                  setMessage(null);
                  setFallbackActive(false);
                  setSelectedKeyHash(entry.keyHash);
                }}
                selection={sourceFilters}
                onSelection={setSourceFilters}
                caption="Choosing values narrows this list to the matching combinations."
                truncated={catalog.truncated}
              />
            ) : !catalogQuery.isLoading ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{editing ? "No retained matched events" : "No unclaimed events retained"}</EmptyTitle>
                  <EmptyDescription>Use the fallback only when no retained sample is available.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : null}
            {payloadQuery.isLoading ? <Spinner aria-label="Loading retained event" /> : null}
            {oversized ? (
              <Alert variant="warn">
                <AlertDescription>
                  The selected payload is too large to display ({oversized.encodedBytes.toLocaleString()} encoded bytes).
                </AlertDescription>
              </Alert>
            ) : sourcePayload && !fallbackActive ? (
              <PayloadView json={sourcePayload} label="Source event payload" />
            ) : null}
            {(!catalog?.entries.length || !canReadSamples) ? (
              <Collapsible className="rounded-lg border">
                <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium">
                  <span className="font-mono" aria-hidden="true">›</span>
                  Advanced: fallback event JSON
                </CollapsibleTrigger>
                <CollapsibleContent className="space-y-2 px-3 pb-3 text-xs">
                  <Field data-invalid={Boolean(pathsResult.error)}>
                    <FieldLabel htmlFor="descriptor-fallback-json">Fallback event JSON</FieldLabel>
                    <Textarea
                      id="descriptor-fallback-json"
                      className="font-mono"
                      rows={10}
                      value={fallbackActive ? fallbackJson : ""}
                      aria-invalid={Boolean(pathsResult.error)}
                      onChange={(event) => {
                        setFallbackJson(event.target.value);
                        setFallbackActive(true);
                        setSelectedKeyHash(null);
                      }}
                    />
                    <FieldDescription>
                      Available only as a fallback when no retained sample can be selected.
                    </FieldDescription>
                    <FieldError>{pathsResult.error}</FieldError>
                  </Field>
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </WizardStepBody>
        ) : current === "identity" ? (
          <WizardStepBody
            full
            lede={editing
              ? "This saved identity contains only the fields the engine keys or matches."
              : "A key accepts any scalar and adds it to the catalog identity; a match requires one exact tagged scalar."}
          >
            <Field data-invalid={Boolean(nameError)}>
              <FieldLabel htmlFor="descriptor-name">Descriptor name</FieldLabel>
              <Input
                id="descriptor-name"
                autoComplete="off"
                disabled={!canWrite}
                aria-invalid={Boolean(nameError)}
                {...form.register("name")}
              />
              <FieldError>{nameError}</FieldError>
            </Field>
            {editing ? (
              <DataTable
                columns={reviewColumns}
                rows={selectors.map((selector, index) => ({ selector, index }))}
                getRowId={({ index }) => String(index)}
                empty={tableEmpty("Add at least one selector.")}
                label="Saved descriptor selectors"
              />
            ) : (
              <DataTable
                columns={guidedColumns}
                rows={scalarPaths}
                getRowId={(path) => path.path}
                empty={tableEmpty("Load a source payload to classify observed scalar fields.")}
                label="Observed scalar fields"
              />
            )}
            {selectors.some((selector, index) => selectors.findIndex((item) => item.path === selector.path) !== index) ? (
              <Alert variant="warn">
                <AlertDescription>
                  This descriptor intentionally uses the same path in more than one selector. Preserve that ordering in Advanced.
                </AlertDescription>
              </Alert>
            ) : null}
            <Collapsible
              defaultOpen={editing || scalarPaths.length === 0}
              className="rounded-lg border"
            >
              <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium">
                <span className="font-mono" aria-hidden="true">›</span>
                {editing ? "Edit ordered selectors" : "Advanced: ordered selector editor"}
              </CollapsibleTrigger>
              <CollapsibleContent className="px-3 pb-3">
                <div className="grid gap-3">
                  {selectorArray.fields.map((arrayItem, index) => {
                    const selector = selectors[index] ?? arrayItem;
                    return (
                      <div className="grid gap-3" key={arrayItem.id}>
                        <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
                          <PathField
                            id={`descriptor-selector-path-${index}`}
                            label={`Selector path ${index + 1}`}
                            value={selector.path}
                            onChange={(path) => updateSelector(index, { ...selector, path })}
                            paths={pathsResult.paths}
                            payload={sourcePayload}
                            placeholder="event.name"
                            error={selectorError(index, "path")}
                          />
                          <Field>
                            <FieldLabel>Selector {index + 1} semantics</FieldLabel>
                            <ToggleGroup
                              aria-label={`Selector ${index + 1} semantics`}
                              value={[isKeySelector(selector) ? "key" : "match"]}
                              onValueChange={([next]) => next && updateSelector(index, next === "key"
                                ? { path: selector.path }
                                : {
                                  path: selector.path,
                                  expected: scalarAtPath(sourcePayload, selector.path)
                                    ?? { type: "string", value: "" },
                                })}
                              disabled={!canWrite}
                              size="sm"
                              variant="outline"
                              spacing={0}
                            >
                              <ToggleGroupItem value="key">Key · any scalar</ToggleGroupItem>
                              <ToggleGroupItem value="match">Match · exact scalar</ToggleGroupItem>
                            </ToggleGroup>
                          </Field>
                        </div>
                        {selector.expected ? (
                          <ScalarEditor
                            index={index}
                            value={selector.expected}
                            onChange={(expected) => updateSelector(index, { ...selector, expected })}
                            error={selectorError(index, "value")}
                          />
                        ) : null}
                        <div className="ml-auto flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Move selector ${index + 1} up`}
                            disabled={!canWrite || index === 0}
                            onClick={() => {
                              selectorArray.move(index, index - 1);
                              revalidate();
                            }}
                          >
                            ↑
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Move selector ${index + 1} down`}
                            disabled={!canWrite || index === selectors.length - 1}
                            onClick={() => {
                              selectorArray.move(index, index + 1);
                              revalidate();
                            }}
                          >
                            ↓
                          </Button>
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            aria-label={`Remove selector ${index + 1}`}
                            disabled={!canWrite}
                            onClick={() => {
                              selectorArray.remove(index);
                              revalidate();
                            }}
                          >
                            Remove
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!canWrite}
                    onClick={() => {
                      selectorArray.append({ path: "" });
                      revalidate();
                    }}
                  >
                    Add selector
                  </Button>
                  {selectorsError ? (
                    <Alert variant="danger">
                      <AlertDescription>{selectorsError}</AlertDescription>
                    </Alert>
                  ) : null}
                </div>
              </CollapsibleContent>
            </Collapsible>
          </WizardStepBody>
        ) : current === "timestamp" ? (
          <WizardStepBody lede="Every metric on this descriptor uses this timestamp unless it sets its own override.">
            <Field>
              <FieldLabel>Timestamp source</FieldLabel>
              <ToggleGroup
                aria-label="Timestamp source"
                value={[timestampSource.kind]}
                onValueChange={([next]) => {
                  if (!next) return;
                  form.setValue(
                    "timestampSource",
                    next === "wallClock"
                      ? { kind: "wallClock" }
                      : { kind: "field", path: "", encoding: "iso8601", onFailure: "wallClockFallback" },
                    { shouldDirty: true, shouldValidate: true },
                  );
                }}
                size="sm"
                variant="outline"
              >
                <ToggleGroupItem value="wallClock">Arrival time</ToggleGroupItem>
                <ToggleGroupItem value="field">Event field</ToggleGroupItem>
              </ToggleGroup>
              <FieldDescription>
                Arrival time buckets by when the engine received the event. An event field reads the time the event itself carries.
              </FieldDescription>
            </Field>
            {timestampSource.kind === "field" ? (
              <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
                <PathField
                  id="descriptor-timestamp-path"
                  label="Timestamp event path"
                  value={timestampSource.path}
                  onChange={(value) => form.setValue("timestampSource", { ...timestampSource, path: value }, { shouldDirty: true, shouldValidate: true })}
                  paths={scalarPaths}
                  payload={sourcePayload}
                  placeholder="timestamp"
                  error={timestampPathError ?? null}
                  invalid={Boolean(timestampPathError)}
                />
                <Field className="gap-1">
                  <FieldLabel htmlFor="descriptor-timestamp-encoding" className="text-xs">Timestamp encoding</FieldLabel>
                  <Select
                    items={[{ value: "iso8601", label: "ISO 8601" }, { value: "epochSeconds", label: "Epoch seconds" }, { value: "epochMillis", label: "Epoch milliseconds" }]}
                    value={timestampSource.encoding}
                    onValueChange={(value) => {
                      if (value) form.setValue("timestampSource", { ...timestampSource, encoding: value as "epochSeconds" | "epochMillis" | "iso8601" }, { shouldDirty: true, shouldValidate: true });
                    }}
                  >
                    <SelectTrigger id="descriptor-timestamp-encoding" size="sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="iso8601">ISO 8601</SelectItem>
                      <SelectItem value="epochSeconds">Epoch seconds</SelectItem>
                      <SelectItem value="epochMillis">Epoch milliseconds</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field className="gap-1">
                  <FieldLabel htmlFor="descriptor-timestamp-failure" className="text-xs">On parse failure</FieldLabel>
                  <Select
                    items={[{ value: "wallClockFallback", label: "Use arrival time" }, { value: "rejectOutput", label: "Reject output" }]}
                    value={timestampSource.onFailure}
                    onValueChange={(value) => {
                      if (value) form.setValue("timestampSource", { ...timestampSource, onFailure: value as "wallClockFallback" | "rejectOutput" }, { shouldDirty: true, shouldValidate: true });
                    }}
                  >
                    <SelectTrigger id="descriptor-timestamp-failure" size="sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="wallClockFallback">Use arrival time</SelectItem>
                      <SelectItem value="rejectOutput">Reject output</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            ) : null}
            {inheritedVersionWarning ? (
              <Alert variant="warn">
                <AlertDescription>{inheritedVersionWarning}</AlertDescription>
              </Alert>
            ) : null}
          </WizardStepBody>
        ) : current === "retention" ? (
          <WizardStepBody lede="Retention is opt-in per descriptor and applies only to future matching events.">
            <Field orientation="horizontal" data-disabled={!canWriteSampling || undefined}>
              <Checkbox
                id="descriptor-retain-matching"
                nativeButton
                render={<button type="button" />}
                checked={samplingEnabled}
                disabled={!canWriteSampling}
                onCheckedChange={(checked) => {
                  form.setValue("samplingEnabled", checked, { shouldDirty: true, shouldValidate: true });
                }}
              />
              <FieldLabel htmlFor="descriptor-retain-matching">Retain future matching events</FieldLabel>
            </Field>
            <Field data-invalid={Boolean(ttlError)}>
              <FieldLabel htmlFor="descriptor-retention-hours">Retention (hours)</FieldLabel>
              <Input
                id="descriptor-retention-hours"
                className="font-mono"
                inputMode="numeric"
                disabled={!canWriteSampling}
                aria-invalid={Boolean(ttlError)}
                {...form.register("ttlHours")}
              />
              <FieldDescription>
                {canWriteSampling
                  ? "Applies to rows sampled after this save."
                  : "Sampling settings are read-only for this session."}
              </FieldDescription>
              <FieldError>{ttlError}</FieldError>
            </Field>
            <Collapsible className="rounded-lg border">
              <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium">
                <span className="font-mono" aria-hidden="true">›</span>
                Raw payload privacy and retention
              </CollapsibleTrigger>
              <CollapsibleContent className="text-muted-foreground space-y-1.5 px-3 pb-3 text-xs leading-relaxed">
                <p>Opt-in stores the full, unredacted event payload. It may contain credentials, personal data, or other sensitive fields.</p>
                <p>TTL changes apply only to rows sampled afterward. Disabling does not purge retained rows.</p>
              </CollapsibleContent>
            </Collapsible>
            {descriptor ? (
              <AiConsentControl
                scope={descriptor.id}
                scopeLabel={`descriptor “${descriptor.name}”`}
                samplingEnabled={descriptor.samplingEnabled}
                canManage={canWriteAi}
              />
            ) : null}
          </WizardStepBody>
        ) : (
          <WizardStepBody full lede="Review the identity and retention policy before it reaches the engine snapshot.">
            {message ? (
              <Alert variant={message.tone}>
                <AlertDescription>{message.text}</AlertDescription>
              </Alert>
            ) : null}
            {suggestionId ? (
              <Alert variant="warn">
                <AlertDescription>This editable suggestion is accepted only if Create descriptor succeeds.</AlertDescription>
              </Alert>
            ) : null}
            {inheritedVersionWarning ? (
              <Alert variant="warn">
                <AlertDescription>{inheritedVersionWarning}</AlertDescription>
              </Alert>
            ) : null}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
              <dt className="text-muted-foreground font-medium">Name</dt>
              <dd><strong>{name}</strong></dd>
              <dt className="text-muted-foreground font-medium">Retention</dt>
              <dd>{samplingEnabled ? `${ttlHours} hours` : "Off"}</dd>
              <dt className="text-muted-foreground font-medium">Timestamp</dt>
              <dd>
                {timestampSource.kind === "wallClock"
                  ? "Arrival time"
                  : `${timestampSource.path} (${timestampSource.encoding}, ${timestampSource.onFailure === "rejectOutput" ? "reject output" : "fall back to arrival time"})`}
              </dd>
              <dt className="text-muted-foreground font-medium">Source</dt>
              <dd>{sourceKind === "catalog" ? "Retained real event" : sourceKind === "suggestion" ? "Editable suggestion" : sourceKind === "fallback" ? "Fallback JSON" : "No sample"}</dd>
            </dl>
            <DataTable
              columns={reviewColumns}
              rows={selectors.map((selector, index) => ({ selector, index }))}
              getRowId={({ index }) => String(index)}
              empty={tableEmpty("Add at least one selector.")}
              label="Ordered descriptor selectors"
            />
            {descriptor?.definitions.length ? (
              <Collapsible className="rounded-lg border">
                <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium">
                  <span className="font-mono" aria-hidden="true">›</span>
                  Affected metrics ({descriptor.definitions.length})
                </CollapsibleTrigger>
                <CollapsibleContent className="text-muted-foreground space-y-2 px-3 pb-3 text-xs">
                  <ul className="list-disc space-y-1 pl-4">
                    {descriptor.definitions.map((definition) => (
                      <li key={definition.id}>{definition.name}{definition.enabled ? "" : " (disabled)"}</li>
                    ))}
                  </ul>
                  <p>Descriptors cannot be deleted. Reassign or disable associated definitions first.</p>
                </CollapsibleContent>
              </Collapsible>
            ) : null}
            {sourcePayload ? <PayloadView json={sourcePayload} label="Review source payload" /> : null}
          </WizardStepBody>
        )}
      </Wizard>
    </View>
  );
}
