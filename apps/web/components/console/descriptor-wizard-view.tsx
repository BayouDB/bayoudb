"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { CheckIcon } from "lucide-react";
import { useFieldArray, useForm, useWatch } from "react-hook-form";
import type { z } from "zod";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
  type TimestampSource,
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
import { useConfirmationDialog } from "./confirmation-dialog";
import { MoreActionsMenu } from "./more-actions-menu";

import {
  api,
  catalogBase,
  decodePayload,
  keyValueText,
  type CatalogPage,
  type CatalogPayload,
  type Descriptor,
} from "./api";
import { AiConsentControl } from "./ai-consent-control";
import { DataTable } from "./data-table";
import { DescriptorDeleteDialog } from "./descriptor-delete-dialog";
import { useFirstRun } from "./first-run-provider";
import { KeyCombinationPicker } from "./key-combination-picker";
import { PathField } from "./path-field";
import { PayloadView } from "./payload-view";
import { Toolbar, View, ViewHeader } from "./primitives";
import { GuidedAuthoringWorkspace, WizardStepBody } from "./wizard";

type SelectorMode = "ignore" | "key" | "match";
type FieldTimestamp = Extract<TimestampSource, { kind: "field" }>;
type DescriptorForm = z.infer<typeof descriptorFormSchema>;
type MutationResponse = {
  value: { descriptorId: string; revision: number };
  snapshotVersion: string;
  suggestionTransition?: "accepted" | "unchanged";
};
type OversizedPayload = { oversized: { keyHash: string; encodedBytes: number } };
type SuggestionsResponse = { suggestions: SuggestionView[] };

/**
 * The closed set of post-creation outcomes carried across the redirect. A
 * descriptor that was created is never reported as a failure: the follow-up
 * transitions that can fail on their own each get their own warning so the
 * operator lands on the saved descriptor knowing exactly what is left to do.
 */
export type DescriptorCreatedResult =
  | "ok"
  | "retention-warning"
  | "suggestion-warning"
  | "retention-and-suggestion-warning";

type SaveOutcome =
  | {
    kind: "created";
    savedId: string;
    result: DescriptorCreatedResult;
  }
  | {
    kind: "updated";
    values: DescriptorForm;
    savedRevision: number;
    samplingWasEnabled: boolean;
  };

const DEFAULT_DESCRIPTOR_TTL_HOURS = 168;
const MIN_DESCRIPTOR_TTL_HOURS = 1;
const MAX_DESCRIPTOR_TTL_HOURS = 720;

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
const RECOMMENDED_TIMESTAMP_NAMES: Record<string, true> = {
  timestamp: true,
  eventTime: true,
  event_time: true,
  occurredAt: true,
  occurred_at: true,
};
const STRICT_RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function recommendedTimestampPath(payload: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  const candidates: string[] = [];
  const visit = (value: unknown, prefix: string) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [name, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${name}` : name;
      if (typeof child === "string"
        && RECOMMENDED_TIMESTAMP_NAMES[name]
        && STRICT_RFC3339.test(child)
        && !Number.isNaN(Date.parse(child))) {
        candidates.push(path);
      }
      visit(child, path);
    }
  };
  visit(parsed, "");
  return candidates.find((path) => path === "timestamp") ?? candidates[0] ?? null;
}


function scalarText(value: TaggedScalar): string {
  if (value.type === "null") return "null";
  if (value.type === "string") return JSON.stringify(value.value);
  return String(value.value);
}

function scalarsEqual(left: TaggedScalar, right: TaggedScalar): boolean {
  return left.type === right.type && scalarText(left) === scalarText(right);
}

export type DescriptorExampleMatch =
  | { kind: "unavailable"; message: string }
  | { kind: "invalid"; message: string }
  | { kind: "match" }
  | { kind: "miss"; path: string; message: string };

/** Evaluate only the descriptor's real typed selector contract against one event. */
export function descriptorExampleMatch(
  payload: string,
  selectors: readonly DescriptorSelector[],
): DescriptorExampleMatch {
  if (!payload) return { kind: "unavailable", message: "Select an example event to validate this rule." };
  try {
    const event = parseExactJson(payload);
    if (!event || typeof event !== "object" || Array.isArray(event) || isExactJsonNumber(event)) {
      return { kind: "invalid", message: "The example must be one JSON object." };
    }
  } catch {
    return { kind: "invalid", message: "The example is not valid JSON." };
  }
  if (!selectors.length) return { kind: "invalid", message: "Add at least one recognition field." };
  for (const selector of selectors) {
    if (!selector.path.trim()) return { kind: "invalid", message: "Every recognition field needs a path." };
    const actual = scalarAtPath(payload, selector.path);
    if (!actual) {
      return {
        kind: "miss",
        path: selector.path,
        message: `${selector.path} is missing or is not a scalar value in this event.`,
      };
    }
    if (selector.expected && !scalarsEqual(actual, selector.expected)) {
      return {
        kind: "miss",
        path: selector.path,
        message: `${selector.path} is ${scalarText(actual)}, not ${scalarText(selector.expected)}.`,
      };
    }
  }
  return { kind: "match" };
}

/**
 * Say what the descriptor does as one sentence in stored order.
 *
 * The operator never has to reconstruct behaviour from a `key`/`match` table:
 * the conjunction is exactly the predicate the engine will evaluate, and the
 * grouping clause is the only consequence of a key that is not in it.
 */
function describeSelectors(selectors: readonly DescriptorSelector[]): {
  sentence: string | null;
  grouping: string | null;
} {
  const clauses = selectors
    .filter(({ path }) => path.trim())
    .map((selector) => selector.expected
      ? `${selector.path} is exactly ${scalarText(selector.expected)}`
      : `${selector.path} is present with any scalar value`);
  const keyPaths = selectors
    .filter((selector) => isKeySelector(selector) && selector.path.trim())
    .map(({ path }) => path);
  return {
    sentence: clauses.length ? `Matches when ${clauses.join(" and ")}.` : null,
    grouping: keyPaths.length ? `Catalog examples are grouped by ${keyPaths.join(", ")}.` : null,
  };
}

/**
 * Place a newly classified observed path at its payload-order position among
 * the other observed paths, so the saved order depends on the event rather
 * than on the order the operator happened to click. Selectors that are not
 * observed in this example — from a suggestion, a saved descriptor, or the
 * Advanced editor — keep their authored position.
 */
function insertObservedSelector(
  selectors: readonly DescriptorSelector[],
  selector: DescriptorSelector,
  observedOrder: ReadonlyMap<string, number>,
): DescriptorSelector[] {
  const position = observedOrder.get(selector.path);
  if (position === undefined) return [...selectors, selector];
  const before = selectors.findIndex((item) => {
    const order = observedOrder.get(item.path);
    return order !== undefined && order > position;
  });
  if (before === -1) return [...selectors, selector];
  return [...selectors.slice(0, before), selector, ...selectors.slice(before)];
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
  initialNotice,
  onboarding = false,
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
  /** One-time result of the create that redirected here. Never free text. */
  initialNotice?: { tone: "ok" | "warn"; text: string };
  onboarding?: boolean;
  canRead: boolean;
  canWrite: boolean;
  canReadSamples: boolean;
  canWriteSampling: boolean;
  canReadSuggestions: boolean;
  canWriteSuggestions: boolean;
  canWriteAi: boolean;
}) {
  const router = useRouter();
  const journey = useFirstRun();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const onboardingEventJson = onboarding ? journey.seed?.eventJson ?? "" : "";
  const recommendedTimestamp = useMemo(
    () => onboardingEventJson ? recommendedTimestampPath(onboardingEventJson) : null,
    [onboardingEventJson],
  );
  const queryClient = useQueryClient();
  const editing = mode === "edit";
  const [descriptor, setDescriptor] = useState(initialDescriptor ?? null);
  const [selectedKeyHash, setSelectedKeyHash] = useState<string | null>(initialKeyHash ?? null);
  const [fallbackJson, setFallbackJson] = useState("");
  const [fallbackActive, setFallbackActive] = useState(false);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [sourceFilters, setSourceFilters] = useState<Record<string, string[]>>({});
  const [suggestionId, setSuggestionId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(
    initialNotice ?? null,
  );
  const noticeConsumed = useRef(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [guidedStep, setGuidedStep] = useState(initialDescriptor ? 1 : 0);
  const [definitionSection, setDefinitionSection] = useState<"recognize" | "time" | "samples">("recognize");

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
        : recommendedTimestamp
          ? { kind: "field", path: recommendedTimestamp, encoding: "iso8601", onFailure: "wallClockFallback" }
          : { kind: "wallClock" },
      samplingEnabled: initialDescriptor?.samplingEnabled ?? onboarding,
      ttlHours: String(initialDescriptor?.samplingTtlHours ?? DEFAULT_DESCRIPTOR_TTL_HOURS),
    },
  });
  const selectorArray = useFieldArray({ control: form.control, name: "selectors" });
  const name = useWatch({ control: form.control, name: "name" });
  const selectors = useWatch({ control: form.control, name: "selectors" });
  const samplingEnabled = useWatch({ control: form.control, name: "samplingEnabled" });
  const ttlHours = useWatch({ control: form.control, name: "ttlHours" });
  const timestampSource = useWatch({ control: form.control, name: "timestampSource" });

  // Comparing the two timestamp policies must not cost the operator the path,
  // encoding, and failure policy they already typed.
  const [fieldTimestampDraft, setFieldTimestampDraft] = useState<FieldTimestamp>(
    initialDescriptor?.timestampSource === "field"
      ? {
        kind: "field",
        path: initialDescriptor.timestampPath ?? "",
        encoding: ({ epoch_seconds: "epochSeconds", epoch_millis: "epochMillis", iso8601: "iso8601" } as const)[initialDescriptor.timestampEncoding ?? "iso8601"],
        onFailure: initialDescriptor.timestampFailurePolicy === "reject_output" ? "rejectOutput" : "wallClockFallback",
      }
      : { kind: "field", path: recommendedTimestamp ?? "", encoding: "iso8601", onFailure: "wallClockFallback" },
  );
  // Turning retention off must not leave an unreachable invalid TTL blocking
  // the commit, so the last whole-hour value in range is always restorable.
  const [lastValidTtlHours, setLastValidTtlHours] = useState(
    String(initialDescriptor?.samplingTtlHours ?? DEFAULT_DESCRIPTOR_TTL_HOURS),
  );
  const ttlRegistration = form.register("ttlHours");

  useEffect(() => {
    void form.trigger();
  }, [form]);

  // The `?created=` result is read once on the server and then dropped from the
  // URL, so a reload or a share never replays a stale creation notice.
  useEffect(() => {
    if (!initialNotice || noticeConsumed.current || !initialDescriptor) return;
    noticeConsumed.current = true;
    router.replace(`/descriptors/${initialDescriptor.id}`, { scroll: false });
  }, [initialDescriptor, initialNotice, router]);

  const sourceBase = editing && descriptor
    ? catalogBase({ kind: "descriptor", descriptorId: descriptor.id })
    : catalogBase({ kind: "unmatched" });

  const catalogQuery = useQuery({
    queryKey: ["control", "catalog", sourceBase, 200],
    queryFn: () => api<CatalogPage>(`${sourceBase}?limit=200`),
    enabled: !onboarding && canRead && canReadSamples && !initialSuggestion,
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

  const sourcePayload = onboardingEventJson || (fallbackActive ? fallbackJson : catalogPayload);
  const sourceKind: "catalog" | "fallback" | "suggestion" | "test-event" | null = onboardingEventJson
    ? "test-event"
    : fallbackActive
      ? "fallback"
      : suggestionId
        ? "suggestion"
        : catalogPayload
          ? "catalog"
          : null;
  const pathsResult = useMemo(() => payloadPaths(sourcePayload), [sourcePayload]);
  const scalarPaths = useMemo(() => pathsResult.paths.filter(({ leaf }) => leaf), [pathsResult.paths]);
  const observedOrder = useMemo(
    () => new Map(scalarPaths.map(({ path }, index) => [path, index] as const)),
    [scalarPaths],
  );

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

  const setGuidedMode = useCallback((path: string, selectorModeValue: SelectorMode) => {
    // A path the Advanced editor duplicated has no single guided meaning; the
    // guided control is withheld rather than silently collapsing the pair.
    if (selectors.filter((selector) => selector.path === path).length > 1) return;
    const index = selectors.findIndex((selector) => selector.path === path);
    if (selectorModeValue === "ignore") {
      if (index === -1) return;
      selectorArray.replace(selectors.filter((_, position) => position !== index));
      revalidate();
      return;
    }
    let next: DescriptorSelector;
    if (selectorModeValue === "key") {
      next = { path };
    } else {
      const expected = scalarAtPath(sourcePayload, path);
      if (!expected) return;
      next = { path, expected };
    }
    if (index === -1) {
      selectorArray.replace(insertObservedSelector(selectors, next, observedOrder));
    } else {
      const replaced = [...selectors];
      replaced[index] = next;
      selectorArray.replace(replaced);
    }
    revalidate();
  }, [observedOrder, revalidate, selectorArray, selectors, sourcePayload]);

  function updateSelector(index: number, selector: DescriptorSelector) {
    form.setValue(`selectors.${index}`, selector, { shouldDirty: true, shouldValidate: true });
  }

  function chooseTimestampKind(kind: TimestampSource["kind"]) {
    form.setValue(
      "timestampSource",
      kind === "wallClock" ? { kind: "wallClock" } : fieldTimestampDraft,
      { shouldDirty: true, shouldValidate: true },
    );
  }

  function updateFieldTimestamp(patch: Partial<Omit<FieldTimestamp, "kind">>) {
    const next: FieldTimestamp = { ...fieldTimestampDraft, ...patch };
    setFieldTimestampDraft(next);
    form.setValue("timestampSource", next, { shouldDirty: true, shouldValidate: true });
  }

  const exampleReady = Boolean(sourcePayload) && !pathsResult.error;
  const eventBlocked = oversized && !fallbackActive
    ? "This example is too large to use. Choose another event shape or provide fallback JSON."
    : !descriptor && !suggestionId && !sourcePayload
      ? "Choose an example event or provide fallback JSON."
      : pathsResult.error
        ? "Provide valid event JSON before continuing."
        : null;
  const identifyBlocked = nameError ?? selectorsError ?? nestedSelectorError ?? null;
  const timestampPathError = (form.formState.errors.timestampSource as { path?: { message?: string } } | undefined)?.path?.message;
  const timestampBlocked = timestampPathError ?? null;
  // An invalid TTL nobody can see must not block the commit, so it only counts
  // while retention is on and the input is rendered.
  const retentionBlocked = samplingEnabled ? ttlError ?? null : null;
  const summary = useMemo(() => describeSelectors(selectors), [selectors]);
  const exampleMatch = useMemo(
    () => descriptorExampleMatch(sourcePayload, selectors),
    [sourcePayload, selectors],
  );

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

  async function toggleEnabled() {
    if (!descriptor || !canWrite) return;
    if (
      descriptor.enabled
      && descriptor.definitions.length > 0
      && !await confirm({
        title: `Disable descriptor “${descriptor.name}”?`,
        description: "Enabled metrics must remain assigned to another active descriptor.",
        confirmLabel: "Disable descriptor",
        variant: "destructive",
      })
    ) return;
    toggleMutation.mutate(descriptor);
  }

  const saveMutation = useMutation({
    mutationFn: async (values: DescriptorForm): Promise<SaveOutcome> => {
      const samplingRequest = async (savedId: string, revision: number) => {
        const sampling = await api<MutationResponse>(`/api/control/descriptors/${savedId}/sampling`, {
          method: "PATCH",
          body: JSON.stringify({
            enabled: values.samplingEnabled,
            ttlHours: Number(values.ttlHours),
            revision,
          }),
        });
        journey.mergeRequiredSnapshotVersion(sampling.snapshotVersion);
        return sampling.value.revision;
      };

      // Creation is committed the moment the POST returns. A later retention or
      // suggestion failure is reported as a warning on the saved descriptor —
      // never as an error on a form that could create a second descriptor.
      if (!descriptor) {
        const result = await api<MutationResponse>("/api/control/descriptors", {
          method: "POST",
          body: JSON.stringify({
            name: values.name,
            selectors: values.selectors,
            timestampSource: values.timestampSource,
            ...(suggestionId ? { suggestionId } : {}),
          }),
        });
        journey.mergeRequiredSnapshotVersion(result.snapshotVersion);
        const savedId = result.value.descriptorId;
        const suggestionWarning = Boolean(suggestionId) && result.suggestionTransition !== "accepted";
        const samplingChanged = values.samplingEnabled
          || Number(values.ttlHours) !== DEFAULT_DESCRIPTOR_TTL_HOURS;
        let retentionWarning = false;
        if (canWriteSampling && samplingChanged) {
          try {
            await samplingRequest(savedId, result.value.revision);
          } catch {
            retentionWarning = true;
          }
        }
        return {
          kind: "created",
          savedId,
          result: retentionWarning && suggestionWarning
            ? "retention-and-suggestion-warning"
            : retentionWarning
              ? "retention-warning"
              : suggestionWarning
                ? "suggestion-warning"
                : "ok",
        };
      }

      let savedRevision = descriptor.revision;
      const samplingWasEnabled = descriptor.samplingEnabled;
      if (canWrite) {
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
      }
      const samplingChanged = values.samplingEnabled !== descriptor.samplingEnabled
        || Number(values.ttlHours) !== descriptor.samplingTtlHours;
      if (canWriteSampling && samplingChanged) {
        savedRevision = await samplingRequest(descriptor.id, savedRevision);
      }
      return { kind: "updated", values, savedRevision, samplingWasEnabled };
    },
    onMutate: () => setMessage(null),
    onSuccess: (outcome) => {
      void queryClient.invalidateQueries({ queryKey: ["control", "descriptors"] });
      if (outcome.kind === "created") {
        if (suggestionId) {
          void queryClient.invalidateQueries({ queryKey: ["control", "suggestions"] });
        }
        journey.setSeed({
          ...(journey.seed ?? {
            eventJson: onboardingEventJson,
            descriptorName: null,
            keyHash: null,
            requiredSnapshotVersion: null,
            metric: null,
            equation: null,
          }),
          descriptorId: outcome.savedId,
          descriptorName: form.getValues("name"),
          keyHash: null,
          equation: null,
        });
        // `replace`, not `push`: Back must not restore a form that would create
        // a second descriptor for work that already committed.
        router.replace(`/descriptors/${outcome.savedId}?created=${outcome.result}`);
        router.refresh();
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
        const path = row.original.path;
        const matching = selectors.filter((selector) => selector.path === path);
        if (matching.length > 1) {
          return (
            <span className="text-muted-foreground text-xs">
              Several rules use this field. Edit them in Advanced selector settings.
            </span>
          );
        }
        const configured = matching[0];
        const sample = scalarAtPath(sourcePayload, path);
        const mode: SelectorMode = !configured ? "ignore" : isKeySelector(configured) ? "key" : "match";
        // Closed state and summary always speak for what is saved; the menu
        // action speaks for this example and replaces the saved value.
        const configuredText = configured?.expected
          ? `Require ${scalarText(configured.expected)}`
          : sample
            ? `Require ${scalarText(sample)}`
            : "Require this exact value";
        const drifted = Boolean(
          configured?.expected && sample && !scalarsEqual(configured.expected, sample),
        );
        return (
          <span className="grid justify-items-end gap-1">
            <Select
              items={[
                { value: "ignore", label: "Ignore this field" },
                { value: "key", label: "Accept any value" },
                { value: "match", label: configuredText },
              ]}
              value={mode}
              onValueChange={(next) => { if (next) setGuidedMode(path, next as SelectorMode); }}
              disabled={!canWrite}
            >
              <SelectTrigger size="sm" aria-label={`Identity rule for ${path}`}>
                <SelectValue />
              </SelectTrigger>
              {/* The trigger sits at the row's right edge, so an end-aligned
                  popup keeps the option descriptions inside the viewport. */}
              <SelectContent align="end" className="w-80">
                <SelectItem value="ignore">
                  <span className="grid min-w-0 gap-0.5 text-left whitespace-normal">
                    <span>Ignore this field</span>
                    <span className="text-muted-foreground text-xs">
                      Setup only; this field is not saved in the descriptor.
                    </span>
                  </span>
                </SelectItem>
                <SelectItem value="key">
                  <span className="grid min-w-0 gap-0.5 text-left whitespace-normal">
                    <span>Accept any value</span>
                    <span className="text-muted-foreground text-xs">
                      The field must be present with a string, number, boolean, or null; metrics can target individual values later.
                    </span>
                  </span>
                </SelectItem>
                <SelectItem value="match" disabled={sample === null}>
                  <span className="grid min-w-0 gap-0.5 text-left whitespace-normal">
                    <span>{sample ? `Require ${scalarText(sample)}` : "Require this exact value"}</span>
                    <span className="text-muted-foreground text-xs">
                      The field must have this exact type and value.
                    </span>
                  </span>
                </SelectItem>
              </SelectContent>
            </Select>
            {drifted ? (
              <span className="text-status-warn text-[11px]">
                Configured exact value differs from this example.
              </span>
            ) : null}
          </span>
        );
      },
      meta: { actions: true },
    },
  ], [canWrite, selectors, setGuidedMode, sourcePayload]);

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

  const messageAlert = message ? (
    <Alert variant={message.tone}>
      <AlertDescription>{message.text}</AlertDescription>
    </Alert>
  ) : null;

  const descriptorSummary = summary.sentence ? (
    <Alert variant="info">
      <AlertTitle>What this descriptor will do</AlertTitle>
      <AlertDescription>
        {summary.sentence}
        {summary.grouping ? ` ${summary.grouping}` : null}
      </AlertDescription>
    </Alert>
  ) : selectorsError ? (
    <Alert variant="danger">
      <AlertDescription>{selectorsError}</AlertDescription>
    </Alert>
  ) : null;

  const lastSeenText = selectedEntry
    ? new Date(selectedEntry.lastSeenAt).toLocaleString()
    : null;
  const fieldCountText = `${scalarPaths.length} field${scalarPaths.length === 1 ? "" : "s"}`;
  const selectedEntryText = selectedEntry
    ? Object.entries(selectedEntry.keyValues)
      .map(([path, value]) => `${path}=${keyValueText(value)}`)
      .join(" · ")
    : "";
  const exampleAlert = onboardingEventJson && exampleReady ? (
    <Alert variant="info">
      <AlertTitle>One-time test event selected</AlertTitle>
      <AlertDescription>{`${fieldCountText} · Available until reload or logout`}</AlertDescription>
    </Alert>
  ) : suggestionId && !sourcePayload ? (
    <Alert variant="info">
      <AlertTitle>Descriptor suggestion loaded</AlertTitle>
      <AlertDescription>
        This draft came from a suggestion; no sampled event backs it.
      </AlertDescription>
    </Alert>
  ) : fallbackActive && exampleReady ? (
    <Alert variant="info">
      <AlertTitle>Example event selected</AlertTitle>
      <AlertDescription>{`${fieldCountText} · Fallback JSON`}</AlertDescription>
    </Alert>
  ) : !fallbackActive && exampleReady && selectedEntry ? (
    <Alert variant="info">
      <AlertTitle>Example event selected</AlertTitle>
      <AlertDescription>
        {`${selectedEntryText || fieldCountText} · Last seen ${lastSeenText}`}
      </AlertDescription>
    </Alert>
  ) : null;

  const fallbackDisclosure = (
    <Collapsible
      className="rounded-lg border"
      open={fallbackOpen || Boolean(oversized) || fallbackActive}
      onOpenChange={setFallbackOpen}
    >
      <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium">
        Paste example JSON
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
  );

  async function enableUnmatchedRetention() {
    if (!canWriteSampling) return;
    try {
      const result = await api<{ snapshotVersion: string }>("/api/control/sampling/unmatched", {
        method: "PATCH",
        body: JSON.stringify({ enabled: true, ttlHours: 24 }),
      });
      journey.mergeRequiredSnapshotVersion(result.snapshotVersion);
      setMessage({ tone: "ok", text: "Unmatched payload retention enabled for 24 hours." });
      void catalogQuery.refetch();
    } catch (cause) {
      setMessage({ tone: "danger", text: cause instanceof Error ? cause.message : "Could not enable unmatched retention." });
    }
  }
  const submit = form.handleSubmit(
    async (values) => {
      if (
        descriptor?.samplingEnabled
        && !values.samplingEnabled
        && !await confirm({
          title: "Disable sampling?",
          description: "Future events will not be retained. Existing samples remain available until their original expiry.",
          confirmLabel: "Disable sampling",
          variant: "destructive",
        })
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
    <View hasToolbar={false}>
      <ViewHeader
        title={descriptor ? descriptor.name : "New descriptor"}
        caption={descriptor
          ? `revision ${descriptor.revision} · ${descriptor.enabled ? "active" : "disabled"}`
          : "Choose an example event, then define how BayouDB recognizes it."}
        actions={
          <>
            <Link className={buttonVariants({ variant: "outline", size: "sm" })} href="/descriptors">
              Back to descriptors
            </Link>
            {descriptor && canWrite && !descriptor.enabled ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                aria-label={`Enable descriptor ${descriptor.name}`}
                onClick={() => void toggleEnabled()}
              >
                Enable
              </Button>
            ) : null}
            {descriptor && canWrite ? (
              <MoreActionsMenu
                size="sm"
                disabled={pending}
                actions={[
                  ...(descriptor.enabled ? [{ label: "Disable descriptor…", destructive: true, onSelect: () => void toggleEnabled() }] : []),
                  { label: "Delete descriptor…", destructive: true, onSelect: () => setDeleteOpen(true) },
                ]}
              />
            ) : null}
          </>
        }
      />
      {descriptor ? (
        <DescriptorDeleteDialog
          descriptor={descriptor}
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onDeleted={() => {
            setDeleteOpen(false);
            router.replace("/descriptors?deleted=1");
          }}
        />
      ) : null}
      <GuidedAuthoringWorkspace
        currentStep={guidedStep}
        onStepChange={setGuidedStep}
        recipe={(
          <>
            <span>{exampleReady ? "Example selected" : suggestionId ? "Suggestion" : "No example"}</span>
            <span aria-hidden="true">→</span>
            <strong>{selectors.length} field{selectors.length === 1 ? "" : "s"}</strong>
            <span aria-hidden="true">→</span>
            <span>{name || "Unnamed descriptor"}</span>
          </>
        )}
        steps={[
        {
          id: "descriptor-example",
          label: "Example",
          title: editing ? "Choose an event to check the rule" : "Choose one example event",
          description: editing
            ? "A retained or pasted event checks the saved recognition rule without changing it."
            : "This event is only the setup example; the fields chosen next become the descriptor.",
          blocked: eventBlocked,
          content: (
          <WizardStepBody
            key="event"
            full
            lede="Choose one real event BayouDB has not classified; it is only the setup example, and the fields you choose next become the descriptor."
          >
            {messageAlert ?? (queryMessage ? (
              <Alert variant="danger">
                <AlertDescription>{queryMessage}</AlertDescription>
              </Alert>
            ) : null)}
            {catalogQuery.isLoading && !catalog ? (
              <Spinner aria-label="Loading event samples" />
            ) : null}
            {/* One retained shape is the whole answer; facets and a one-row
                table would only ask the operator to confirm it twice. */}
            {catalog && catalog.entries.length > 1 ? (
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
                facetDisclosureLabel="Filter event shapes"
                showSelectionHash={false}
              />
            ) : null}
            {catalog && catalog.entries.length === 0 && !catalogQuery.isLoading ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>No unclassified events retained</EmptyTitle>
                  <EmptyDescription>Choose how to provide one grounding event.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent className="grid gap-2">
                  <Button type="button" onClick={() => journey.openSender()}>Send a sample event</Button>
                  <Button type="button" variant="outline" onClick={() => setFallbackOpen(true)}>Paste example JSON</Button>
                  <Button type="button" variant="outline" disabled={!canWriteSampling} onClick={() => void enableUnmatchedRetention()}>
                    Retain all event payloads that no descriptor matches for 24 hours
                  </Button>
                  <p className="text-muted-foreground text-xs">This stores raw unmatched payloads so BayouDB can discover new shapes. They are deleted after 24 hours.</p>
                </EmptyContent>
              </Empty>
            ) : null}
            {payloadQuery.isLoading ? <Spinner aria-label="Loading retained event" /> : null}
            {oversized && !fallbackActive ? (
              <Alert variant="warn">
                <AlertTitle>This example is too large to use.</AlertTitle>
                <AlertDescription>
                  Choose another event shape or provide fallback JSON ({oversized.encodedBytes.toLocaleString()} encoded bytes).
                </AlertDescription>
              </Alert>
            ) : null}
            {exampleAlert}
            {exampleReady && !fallbackActive ? (
              <PayloadView json={sourcePayload} label="Example event payload" />
            ) : null}
            {!onboarding
              && (!catalog?.entries.length || !canReadSamples || oversized)
              && (catalog?.entries.length !== 0 || fallbackOpen || fallbackActive || Boolean(oversized) || !canReadSamples)
              ? fallbackDisclosure
              : null}
          </WizardStepBody>
          ),
        },
        {
          id: "descriptor-define",
          label: "Define",
          title: definitionSection === "recognize"
            ? "What makes this event recognizable?"
            : definitionSection === "time"
              ? "Which time belongs to the event?"
              : "Should BayouDB retain future examples?",
          description: "Identity is the common path. Time and sample retention keep safe defaults unless you choose to change them.",
          blocked: identifyBlocked ?? timestampBlocked ?? retentionBlocked,
          content: (
          <div className="grid content-start gap-3.5">
          <ToggleGroup
            aria-label="Descriptor definition section"
            value={[definitionSection]}
            onValueChange={([next]) => { if (next) setDefinitionSection(next as typeof definitionSection); }}
            size="sm"
            variant="outline"
            spacing={0}
          >
            <ToggleGroupItem value="recognize">Recognition</ToggleGroupItem>
            <ToggleGroupItem value="time">Time</ToggleGroupItem>
            <ToggleGroupItem value="samples">Samples</ToggleGroupItem>
          </ToggleGroup>
          {definitionSection === "recognize" ? (
          <WizardStepBody
            key="identify"
            full
            lede="Choose which fields decide whether an event belongs to this descriptor."
          >
            {messageAlert}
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
                empty={tableEmpty("Load an example event to classify observed scalar fields.")}
                label="Observed scalar fields"
              />
            )}
            {descriptorSummary}
            {selectors.some((selector, index) => selectors.findIndex((item) => item.path === selector.path) !== index) ? (
              <Alert variant="warn">
                <AlertDescription>
                  This descriptor intentionally uses the same path in more than one selector. Preserve that ordering in Advanced.
                </AlertDescription>
              </Alert>
            ) : null}
            {/* Controlled, because a draft with selectors but no example — a
                suggestion — has nothing to show in the guided table, and the
                operator must still see what they are about to create. */}
            <Collapsible
              className="rounded-lg border"
              open={advancedOpen || editing || (scalarPaths.length === 0 && selectors.length > 0)}
              onOpenChange={setAdvancedOpen}
            >
              <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium">
                <span className="font-mono" aria-hidden="true">›</span>
                Advanced selector settings
              </CollapsibleTrigger>
              <CollapsibleContent className="px-3 pb-3">
                <div className="grid gap-3">
                  <p className="text-muted-foreground text-xs">
                    Selector order changes index identity; leave it unchanged unless you are matching a known descriptor contract.
                  </p>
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
          ) : null}
          {definitionSection === "time" ? (
          <WizardStepBody key="timestamp" lede="Every metric on this descriptor uses this timestamp unless it sets its own override.">
            {messageAlert}
            <Field>
              <FieldLabel>Timestamp source</FieldLabel>
              {/* Each choice is its own surface: the pressed one is marked by a
                  check, a border, and a background, never by colour alone. */}
              <ToggleGroup
                aria-label="Timestamp source"
                className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2"
                value={[timestampSource.kind]}
                onValueChange={([next]) => {
                  if (next) chooseTimestampKind(next as TimestampSource["kind"]);
                }}
                variant="outline"
              >
                <ToggleGroupItem
                  value="wallClock"
                  aria-label="Arrival time"
                  className="h-auto flex-col items-start gap-1 whitespace-normal p-3 text-left aria-pressed:border-primary aria-pressed:bg-control-active"
                >
                  <span className="flex w-full items-center gap-1.5">
                    <span className="font-medium">Arrival time</span>
                    {!recommendedTimestamp ? <Badge variant="info">Recommended</Badge> : null}
                    <CheckIcon
                      aria-hidden="true"
                      className="ml-auto opacity-0 group-aria-pressed/toggle:opacity-100"
                    />
                  </span>
                  <span className="text-muted-foreground text-xs font-normal">
                    Use when BayouDB receives the event. Works without a timestamp field.
                  </span>
                </ToggleGroupItem>
                <ToggleGroupItem
                  value="field"
                  aria-label="Event field"
                  className="h-auto flex-col items-start gap-1 whitespace-normal p-3 text-left aria-pressed:border-primary aria-pressed:bg-control-active"
                >
                  <span className="flex w-full items-center gap-1.5">
                    <span className="font-medium">Event field</span>
                    {recommendedTimestamp ? <Badge variant="info">Recommended</Badge> : null}
                    <CheckIcon
                      aria-hidden="true"
                      className="ml-auto opacity-0 group-aria-pressed/toggle:opacity-100"
                    />
                  </span>
                  <span className="text-muted-foreground text-xs font-normal">
                    {recommendedTimestamp ? `Use ${recommendedTimestamp} (observed ISO 8601)` : "Use a timestamp carried by the event; choose its path, encoding, and parse-failure behavior."}
                  </span>
                </ToggleGroupItem>
              </ToggleGroup>
            </Field>
            {timestampSource.kind === "field" ? (
              <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
                <PathField
                  id="descriptor-timestamp-path"
                  label="Timestamp event path"
                  value={timestampSource.path}
                  onChange={(value) => updateFieldTimestamp({ path: value })}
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
                      if (value) updateFieldTimestamp({ encoding: value as FieldTimestamp["encoding"] });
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
                    items={[{ value: "wallClockFallback", label: "Fall back to arrival time" }, { value: "rejectOutput", label: "Reject output" }]}
                    value={timestampSource.onFailure}
                    onValueChange={(value) => {
                      if (value) updateFieldTimestamp({ onFailure: value as FieldTimestamp["onFailure"] });
                    }}
                  >
                    <SelectTrigger id="descriptor-timestamp-failure" size="sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="wallClockFallback">Fall back to arrival time</SelectItem>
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
          ) : null}
          {definitionSection === "samples" ? (
          <WizardStepBody key="retention" lede="Retain future raw event payloads only when you need samples for metric authoring.">
            {messageAlert}
            <Field orientation="horizontal" data-disabled={!canWriteSampling || undefined}>
              <Checkbox
                id="descriptor-retain-matching"
                checked={samplingEnabled}
                disabled={!canWriteSampling}
                onCheckedChange={(checked) => {
                  form.setValue("samplingEnabled", checked, { shouldDirty: true, shouldValidate: true });
                  // Restore the last valid TTL so an invalid value cannot hide
                  // behind a collapsed field and block the commit.
                  if (!checked) {
                    form.setValue("ttlHours", lastValidTtlHours, { shouldDirty: true, shouldValidate: true });
                  }
                }}
              />
              {/* Base UI points the visible control at `<id>-label`; without
                  that id the checkbox has no accessible name. */}
              <FieldLabel id="descriptor-retain-matching-label" htmlFor="descriptor-retain-matching">
                Retain future matching events
              </FieldLabel>
              <Badge variant={samplingEnabled ? "ok" : "off"}>
                {samplingEnabled ? "Retaining" : "Not retaining"}
              </Badge>
            </Field>
            {samplingEnabled ? (
              <>
                <Alert variant="warn">
                  <AlertDescription>
                    Retains the full, unredacted event payload. It may contain credentials or personal data.
                  </AlertDescription>
                </Alert>
                <Field data-invalid={Boolean(ttlError)}>
                  <FieldLabel htmlFor="descriptor-retention-hours">Retention (hours)</FieldLabel>
                  <Input
                    id="descriptor-retention-hours"
                    className="font-mono"
                    inputMode="numeric"
                    disabled={!canWriteSampling}
                    aria-invalid={Boolean(ttlError)}
                    {...ttlRegistration}
                    onChange={(event) => {
                      void ttlRegistration.onChange(event);
                      const value = Number(event.target.value);
                      if (
                        Number.isInteger(value)
                        && value >= MIN_DESCRIPTOR_TTL_HOURS
                        && value <= MAX_DESCRIPTOR_TTL_HOURS
                      ) setLastValidTtlHours(event.target.value);
                    }}
                  />
                  <FieldDescription>
                    {canWriteSampling
                      ? "Applies to rows sampled after this save."
                      : "Sampling settings are read-only for this session."}
                  </FieldDescription>
                  <FieldError>{ttlError}</FieldError>
                </Field>
              </>
            ) : null}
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
          ) : null}
          </div>
          ),
        },
        {
          id: "descriptor-review",
          label: "Review",
          title: descriptor ? "Review and save this descriptor" : "Review and create this descriptor",
          description: "Confirm the recognition rule against this one event. This is evidence, not a traffic estimate.",
          blocked: eventBlocked ?? identifyBlocked ?? timestampBlocked ?? retentionBlocked,
          content: (
          <WizardStepBody key="review" full lede="Confirm what this descriptor will do before it reaches the engine.">
            <Alert variant={exampleMatch.kind === "match" ? "ok" : exampleMatch.kind === "miss" || exampleMatch.kind === "invalid" ? "warn" : "info"}>
              <AlertTitle>
                {exampleMatch.kind === "match"
                  ? "Matches this selected event"
                  : exampleMatch.kind === "miss"
                    ? "Does not match this selected event"
                    : exampleMatch.kind === "invalid"
                      ? "Rule or event is incomplete"
                      : "No validation event selected"}
              </AlertTitle>
              <AlertDescription>
                {exampleMatch.kind === "match"
                  ? "Every ordered selector accepts this one event. This does not estimate event volume or confidence."
                  : exampleMatch.message}
              </AlertDescription>
            </Alert>
            {messageAlert}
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
            {descriptorSummary}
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
              <dt className="text-muted-foreground font-medium">Example</dt>
              <dd>{sourceKind === "catalog" ? "Retained real event" : sourceKind === "suggestion" ? "Editable suggestion" : sourceKind === "fallback" ? "Fallback JSON" : "No example"}</dd>
            </dl>
            <Collapsible className="rounded-lg border">
              <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium">
                <span className="font-mono" aria-hidden="true">›</span>
                Technical selector details
              </CollapsibleTrigger>
              <CollapsibleContent className="px-3 pb-3">
                <DataTable
                  columns={reviewColumns}
                  rows={selectors.map((selector, index) => ({ selector, index }))}
                  getRowId={({ index }) => String(index)}
                  empty={tableEmpty("Add at least one selector.")}
                  label="Ordered descriptor selectors"
                />
              </CollapsibleContent>
            </Collapsible>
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
                  <p>Deleting this descriptor is blocked only while an enabled metric relies on it as its last active descriptor.</p>
                </CollapsibleContent>
              </Collapsible>
            ) : null}
            {sourcePayload ? <PayloadView json={sourcePayload} label="Review example payload" /> : null}
          </WizardStepBody>
          ),
        },
        ]}
        status={message?.text ?? eventBlocked ?? identifyBlocked ?? timestampBlocked ?? retentionBlocked ?? "Ready to save."}
        actions={canWrite || (descriptor && canWriteSampling) ? (
          <Button
            type="button"
            size="sm"
            disabled={pending || Boolean(eventBlocked) || Boolean(identifyBlocked) || Boolean(timestampBlocked) || Boolean(retentionBlocked)}
            onClick={() => void submit()}
          >
            {pending ? "Saving…" : descriptor ? canWrite ? "Save descriptor" : "Save retention" : "Create descriptor"}
          </Button>
        ) : null}
      />
      {confirmationDialog}
    </View>
  );
}
