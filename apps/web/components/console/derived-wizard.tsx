"use client";
import { CalculationPicker, EquationBuilder, type Calculation } from "./equation-builder";
import { chooseOperand, chooseOperation } from "@/lib/ui/guided-equation";
import { saveCalculation, suggestAlias } from "@/lib/ui/derived-authoring-model";
import { scalarCalculation } from "@/lib/derived/calculations";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EquationCalculationsEditor } from "./equation-calculations-editor";
import { EquationAnalysisPanel } from "./equation-analysis-panel";
import { useEquationPreview } from "./use-equation-preview";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { DerivedMetricStatus } from "@/lib/db/derived";
import { parseDerivedPreviewQuery, type DerivedMetricDraft } from "@/lib/derived/draft";
import { useConfirmationDialog } from "./confirmation-dialog";
import {
  blankDerivedState,
  buildDerivedPreviewQuery,
  draftForExecution,
  draftFromVersion,
  initialDerivedPreviewQuery,
  minimumBucketFor,
  mintsNewVersion,
  sourceVersionsFromDefinitions,
  stateFromDraft,
  stepDiagnostics,
  type DerivedAuthoringState,
  type DerivedPreviewQueryState,
  type DerivedStepId,
} from "@/lib/ui/derived-authoring-model";

import {
  api,
  ApiRequestError,
  metricBrowserUrl,
  type Definition,
  type Namespace,
} from "./api";
import { DerivedAlignmentStep } from "./derived-alignment-canvas";
import { DerivedCalculateStep } from "./derived-formula-editor";
import { DerivedInputsStep } from "./derived-input-dialog";
import { DerivedPreviewPanel } from "./derived-preview-panel";
import { DerivedReviewStep } from "./derived-review-step";
import type { DerivedPreviewResponse, DerivedView, PreviewIssue, PreviewStatus } from "./derived-types";
import { useFirstRun } from "./first-run-provider";
import { scheduleAuthoringValidation } from "./authoring-evidence";
import { View, ViewHeader } from "./primitives";
import { GuidedAuthoringWorkspace, type GuidedAuthoringStep } from "./wizard";

export type { DerivedPreviewColumn, DerivedPreviewResponse, DerivedView } from "./derived-types";

/**
 * The mounted equation authoring workspace.
 *
 * This file owns route calls and preview freshness. Every decision about the
 * draft lives in `lib/ui/derived-authoring-model.ts`, while the source,
 * definition, and result editors retain their own interaction state machines.
 */

type ValidationResponse = {
  diagnostics: { field: string; message: string }[];
  formulaSummary: string;
  minimumGranularitySeconds: number;
};

const STATUS_TONE: Record<DerivedMetricStatus, "ok" | "warn" | "off"> = {
  current: "ok",
  needs_review: "warn",
  disabled: "off",
};

function useDebouncedValue<T>(value: T): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    return scheduleAuthoringValidation(() => setDebounced(value));
  }, [value]);
  return debounced;
}

export function DerivedWizard({
  namespaces,
  initialNamespaceId,
  initialSourceId,
  returnTo,
  definition,
}: {
  namespaces: Namespace[];
  /**
   * For a new draft, a validated `?namespace=` or the marked default. For an
   * edit, always the definition's persisted namespace.
   */
  initialNamespaceId: string;
  initialSourceId?: string;
  /** A validated relative browser URL to return to, or null for a direct visit. */
  returnTo: string | null;
  definition?: DerivedView | null;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const journey = useFirstRun();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const [calculation, setCalculation] = useState<Calculation>(definition ? "custom" : "percentage");
  const [preset, setPreset] = useState(() => blankDerivedState(initialNamespaceId));
  const [custom, setCustom] = useState<DerivedAuthoringState | null>(() =>
    definition ? stateFromDraft(draftFromVersion(definition)) : null);
  // Until the first custom edit, opening the editor always follows the current
  // preset. Keep the full custom draft afterwards, including incomplete text.
  const guided = calculation !== "custom";
  const state = guided ? preset : custom ?? preset;
  const setState = (next: DerivedAuthoringState) => guided ? setPreset(next) : setCustom(next);
  const [activeAlignmentSlot, setActiveAlignmentSlot] = useState<number | null>(null);
  const [automaticPreview, setAutomaticPreview] = useState(false);
  const [mode, setMode] = useState("formula");
  const [alignmentOpen, setAlignmentOpen] = useState(false);
  const [guidedStep, setGuidedStep] = useState<DerivedStepId>("inputs");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewQuery, setPreviewQuery] = useState<DerivedPreviewQueryState>(() =>
    initialDerivedPreviewQuery(
      definition ? draftFromVersion(definition) : blankDerivedState(initialNamespaceId).draft,
      [],
    ));
  const [bucketEdited, setBucketEdited] = useState(false);
  const [groupEdited, setGroupEdited] = useState(false);

  const namespaceId = state.draft.namespaceId;
  const catalogQuery = useQuery({
    // A derived metric may only pin sources from its own namespace, so the
    // authoring catalog is scoped to the draft's namespace rather than global.
    queryKey: ["control", "definitions", "history", namespaceId],
    queryFn: ({ signal }) =>
      api<{ definitions: Definition[] }>(
        `/api/control/definitions?namespaceId=${namespaceId}&history=true`,
        { signal },
      ),
    enabled: Boolean(namespaceId),
  });
  const catalog = useMemo(
    () => sourceVersionsFromDefinitions(catalogQuery.data?.definitions ?? []),
    [catalogQuery.data],
  );
  const catalogStatus = catalogQuery.isPending ? "loading" : catalogQuery.isError ? "error" : "ready";

  useEffect(() => {
    if (definition || !initialSourceId || initialNamespaceId !== namespaceId) return;
    const source = catalog.find(s => s.definitionId === initialSourceId && s.isCurrent);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- resolve a route selection only against the authorized catalog
    if (source) setPreset(previous => previous.draft.inputs.length ? previous :
      chooseOperand(previous, calculation === "custom" ? "percentage" : calculation, 0, source));
  }, [catalog, initialNamespaceId, initialSourceId, namespaceId, calculation, definition]);

  /**
   * Leave authoring. A valid `returnTo` is where the operator came from; a direct
   * visit falls back to the canonical browser URL for the draft's own namespace
   * and kind, so Back never strands them on an empty scope.
   */
  const close = (savedNamespaceId?: string) => {
    const fallback = metricBrowserUrl({ namespaceId: savedNamespaceId ?? namespaceId, kind: "all" });
    router.push(savedNamespaceId ? fallback : returnTo ?? fallback);
    router.refresh();
  };

  /**
   * Changing the namespace of a *new* draft invalidates every pinned source, so
   * it is confirmed and then rebuilt from blank, preserving only the identity
   * fields the operator typed rather than silently dropping their work.
   */
  async function changeNamespace(nextNamespaceId: string) {
    if (nextNamespaceId === namespaceId) return;
    if (preset.draft.inputs.length || custom?.draft.inputs.length || custom?.formulaText.trim()) {
      const confirmed = await confirm({
        title: "Change namespace and clear the equation?",
        description: "Changing namespace clears the inputs, alignment and formulas in both the preset and custom editor.",
        confirmLabel: "Change namespace",
        variant: "destructive",
      });
      if (!confirmed) return;
    }
    const blank = blankDerivedState(nextNamespaceId);
    setCustom(null);
    setPreset({
      ...blank,
      draft: {
        ...blank.draft,
        name: state.draft.name,
        description: state.draft.description,
        enabled: state.draft.enabled,
        outputUnit: state.draft.outputUnit,
      },
    });
    setGuidedStep("inputs");
    setMode("formula");
    setActiveAlignmentSlot(null);
    router.replace(`/metrics/derived/new?namespace=${nextNamespaceId}${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ""}`);
  }

  const { draft } = state;
  const minimumBucket = minimumBucketFor(draft, catalog);
  const publishDiagnostics = stepDiagnostics(state, catalog, "publish");
  const readinessCandidate = useMemo(() => draftForExecution(state, "publish"), [state]);
  const debouncedReadinessCandidate = useDebouncedValue(readinessCandidate);
  const readinessQuery = useQuery({
    queryKey: ["control", "derived", "authoring-readiness", debouncedReadinessCandidate],
    queryFn: ({ signal }) => api<ValidationResponse>("/api/control/derived/validate", {
      method: "POST",
      signal,
      body: JSON.stringify({ draft: debouncedReadinessCandidate }),
    }),
    enabled: debouncedReadinessCandidate !== null,
  });
  const readinessCurrent = readinessCandidate !== null
    && JSON.stringify(readinessCandidate) === JSON.stringify(debouncedReadinessCandidate);
  const readinessDiagnostics = readinessCurrent ? readinessQuery.data?.diagnostics ?? [] : [];

  // The preview question tracks the draft until the operator takes it over.
  // Effects, not render-time state writes: a render that calls `setState` on
  // every pass is one equality-guard mistake away from an infinite loop.
  useEffect(() => {
    if (bucketEdited || !minimumBucket) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- synchronizes unedited query default to draft
    setPreviewQuery((query) =>
      (query.bucketSeconds === String(minimumBucket) ? query : { ...query, bucketSeconds: String(minimumBucket) }));
  }, [bucketEdited, minimumBucket]);

  const dimensionNames = useMemo(() => draft.outputDimensions.map(({ name }) => name), [draft.outputDimensions]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- removes invalid query dimensions after a draft edit
    setPreviewQuery((query) => {
      const declared = new Set(dimensionNames);
      // A dimension that no longer exists cannot be grouped or filtered by,
      // whether or not the operator has taken the question over.
      const groupBy = groupEdited
        ? query.groupBy.filter((name) => declared.has(name))
        : dimensionNames;
      const filters = query.filters.filter((filter) => declared.has(filter.label));
      return JSON.stringify(groupBy) === JSON.stringify(query.groupBy) && filters.length === query.filters.length
        ? query
        : { ...query, groupBy, filters };
    });
  }, [dimensionNames, groupEdited]);

  const validateMutation = useMutation({
    mutationFn: (candidate: DerivedMetricDraft) => api<ValidationResponse>("/api/control/derived/validate", {
      method: "POST",
      body: JSON.stringify({ draft: candidate }),
    }),
  });
  const publishMutation = useMutation({
    mutationFn: (candidate: DerivedMetricDraft) => (definition
      ? api<{ definitionId: string; version: number; versionCreated: boolean }>(`/api/control/derived/${definition.definitionId}`, {
        method: "PATCH",
        body: JSON.stringify({ ...candidate, revision: definition.revision }),
      })
      : api<{ definitionId: string; version: number; versionCreated: boolean }>("/api/control/derived", {
        method: "POST",
        body: JSON.stringify(candidate),
      })),
  });
  const reviewMutation = useMutation({
    mutationFn: () => api<{ draft: DerivedMetricDraft; changedSlots: number[] }>(
      `/api/control/derived/${definition!.definitionId}/review-source-update`,
      { method: "POST", body: JSON.stringify({ revision: definition!.revision }) },
    ),
  });

  /**
   * Why this stage's preview cannot run *right now*, addressed to the owning
   * step. Derived on every render rather than stored: a stored reason survives
   * the edit that fixes it, and a panel still saying "a value is expected
   * here" after the operator supplied one is worse than saying nothing.
   */
  const previewBlockers: PreviewIssue[] = useMemo(() => {
    const diagnostics = stepDiagnostics(state, catalog, "calculation_preview");
    return (["inputs", "align", "calculate", "review"] as const).flatMap((step) =>
      diagnostics[step].map((message) => ({ step, field: step, message })));
  }, [state, catalog]);

  let previewRequest: { draft: DerivedMetricDraft; stage: "calculation"; query: ReturnType<typeof buildDerivedPreviewQuery> } | null = null;
  let queryError: string | null = null;
  if (!previewBlockers.length) {
    try {
      const query = parseDerivedPreviewQuery(buildDerivedPreviewQuery(previewQuery));
      if (query.timeMode !== "range" && (!minimumBucket || !query.bucketSeconds || query.bucketSeconds % minimumBucket !== 0)) {
        throw new Error(`Bucket must be a positive multiple of ${minimumBucket || "the input resolution"} seconds.`);
      }
      if (previewQuery.filters.some((filter) => !filter.values.trim())) throw new Error("Add a value to every preview filter or remove the unfinished filter.");
      previewRequest = { draft: draftForExecution(state, "calculation_preview")!, stage: "calculation", query };
    } catch (cause) { queryError = cause instanceof Error ? cause.message : "Check the preview range and interval."; }
  }
  const preview = useEquationPreview<DerivedPreviewResponse>("/api/control/derived/preview", previewRequest, automaticPreview, mode === "formula" || guidedStep === "review");
  const fingerprint = JSON.stringify(previewRequest);
  const previousPreview = preview.resultKey && JSON.parse(preview.resultKey).draft.namespaceId === namespaceId ? preview.result : null;
  const previewStatus: PreviewStatus = preview.loading
    ? { kind: "loading", previous: previousPreview }
    : preview.error ? { kind: "error", message: preview.error.message, fields: preview.error instanceof ApiRequestError ? preview.error.fields : undefined, previous: previousPreview }
    : previousPreview ? { kind: "success", result: previousPreview, fingerprint: preview.resultKey! }
    : { kind: "idle" };
  const effectivePreviewStatus: PreviewStatus = previewBlockers.length || queryError
    ? { kind: "blocked", reasons: [...previewBlockers, ...(queryError ? [{ step: "calculate" as const, field: "query", message: queryError }] : [])], previous: previousPreview }
    : previewStatus;

  function runPreview() {
    if (previewRequest) preview.run();
  }

  async function publish() {
    setMessage(null);
    setError(null);
    const candidate = draftForExecution(state, "publish");
    if (!candidate) {
      setError(state.formulaCompilation.ok ? null : state.formulaCompilation.message);
      return;
    }
    try {
      const validation = await validateMutation.mutateAsync(candidate);
      if (validation.diagnostics.length) {
        setError(validation.diagnostics.map(({ field, message: text }) => `${field}: ${text}`).join("; "));
        return;
      }
      const result = await publishMutation.mutateAsync(candidate);
      setMessage(result.versionCreated
        ? `Published as version v${result.version}.`
        : "Saved; no new version was needed.");
      if (journey.seed) {
        journey.setSeed({
          ...journey.seed,
          equation: {
            namespaceId: candidate.namespaceId,
            definitionId: result.definitionId,
            name: candidate.name,
          },
        });
      }
      // A successful save ignores `returnTo`: the operator wants the row they
      // just wrote, selected, in the namespace it landed in.
      await queryClient.invalidateQueries({ queryKey: ["control", "catalog", candidate.namespaceId], exact: true });
      await queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true });
      router.replace(metricBrowserUrl({
        namespaceId: candidate.namespaceId,
        kind: "all",
        selected: result.definitionId,
        notice: "equation-published",
      }));
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not publish this equation.");
    }
  }

  async function reviewSourceUpdate() {
    setMessage(null);
    setError(null);
    try {
      const result = await reviewMutation.mutateAsync();
      setState(stateFromDraft(result.draft));
      setActiveAlignmentSlot(result.changedSlots[0] ?? null);
      setGuidedStep("inputs");
      setMessage(result.changedSlots.length
        ? `Re-pinned ${result.changedSlots.length} input(s). Review the affected inputs and reconnect alignment.`
        : "Every input is already pinned to its source's current version.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not review the source update.");
    }
  }

  function changeCalculation(next: Calculation) {
    if (next === calculation) return;
    if (next !== "custom") setPreset(chooseOperation(preset, next));
    setCalculation(next);
    setMode("formula");
    setMessage(null);
    setError(null);
  }

  async function editPresetFormula() {
    if (custom) {
      const replace = await confirm({
        title: "Replace your custom draft?",
        description: "Editing this preset replaces your custom formula, inputs and review details. To keep working on that draft, cancel and choose Custom formula.",
        confirmLabel: "Replace draft",
        variant: "destructive",
      });
      if (!replace) return;
      setCustom(null);
      setActiveAlignmentSlot(null);
      setAlignmentOpen(false);
    }
    changeCalculation("custom");
    requestAnimationFrame(() => {
      const editor = document.getElementById("derived-formula");
      if (editor instanceof HTMLTextAreaElement) {
        editor.focus({ preventScroll: true });
        editor.setSelectionRange(editor.value.length, editor.value.length);
        editor.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function editStep(step: DerivedStepId) {
    setGuidedStep(step);
    if (step === "align") setAlignmentOpen(true);
    if (step !== "review") setMode("formula");
  }
  const pending = validateMutation.isPending || publishMutation.isPending;
  const willMint = definition ? mintsNewVersion(definition.currentVersion, draft) : false;

  const previewPanel = (
    <DerivedPreviewPanel
      compact={guided && guidedStep !== "review"}
      step="calculate"
      stage="calculation"
      draft={draft}
      formulaText={state.formulaText}
      query={previewQuery}
      status={effectivePreviewStatus}
      currentFingerprint={fingerprint}
      onQueryChange={(next) => {
        if (next.bucketSeconds !== previewQuery.bucketSeconds) setBucketEdited(true);
        if (JSON.stringify(next.groupBy) !== JSON.stringify(previewQuery.groupBy)) setGroupEdited(true);
        setPreviewQuery(next);
      }}
      resultDraft={preview.resultKey ? JSON.parse(preview.resultKey).draft : undefined}
      resultTimeMode={preview.resultKey ? JSON.parse(preview.resultKey).query.timeMode : undefined}
      resultBucketSeconds={preview.resultKey ? JSON.parse(preview.resultKey).query.bucketSeconds : undefined}
      autoPreview={automaticPreview}
      onAutoPreviewChange={setAutomaticPreview}
      onRun={runPreview}
      onEditStep={editStep}
    />
  );

  const showAlignment = draft.inputs.length > 1 || state.alignmentMode === "custom";
  const publishBlocked = (["inputs", "align", "calculate", "review"] as const)
    .flatMap((step) => publishDiagnostics[step])[0] ?? null;

  const namespaceSelector = (
    <div className="flex max-w-sm flex-wrap items-center gap-2">
      <Label htmlFor="derived-namespace" className="text-xs">Namespace</Label>
      <Select
        items={namespaces.map((item) => ({ value: item.id, label: item.name }))}
        value={namespaceId}
        disabled={Boolean(definition)}
        onValueChange={(value) => { if (value) void changeNamespace(value); }}
      >
        <SelectTrigger id="derived-namespace" size="sm" title={definition ? "Published equations cannot move between namespaces" : undefined}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>{namespaces.map((item) => <SelectItem key={`namespace:${item.id}`} value={item.id}>{item.name}</SelectItem>)}</SelectContent>
      </Select>
      {definition ? <span className="text-muted-foreground text-xs">Published equations cannot move between namespaces.</span> : null}
    </div>
  );
  const inputsEditor = (
    <div className="grid min-w-0 max-w-4xl gap-4 rounded-lg border bg-card p-3 sm:p-5">
      {message ? <Alert variant="info" role="status"><AlertDescription>{message}</AlertDescription></Alert> : null}
      <DerivedInputsStep
        namespace={namespaceSelector}
        state={state}
        catalog={catalog}
        catalogStatus={catalogStatus}
        valueDiscoveryRange={previewQuery}
        onChange={setState}
        onRetryCatalog={() => void catalogQuery.refetch()}
      />
      {mode === "formula" && draft.inputs.length > 0 && (
        <EquationCalculationsEditor state={state} onChange={setState} />
      )}
      {state.alignmentMode === "automatic" && draft.inputs.length === 1 ? (
        <Alert variant="info">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>Result labels follow the Base metric automatically.</span>
            <Button type="button" size="xs" variant="outline" onClick={() => { setState({ ...state, alignmentMode: "custom" }); setGuidedStep("align"); setAlignmentOpen(true); }}>Customize dimensions</Button>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
  const alignmentEditor = (
    <section aria-label="Input alignment" className="max-w-5xl">
      <DerivedAlignmentStep
        state={state}
        catalog={catalog}
        activeInputSlot={activeAlignmentSlot}
        onActiveInputChange={setActiveAlignmentSlot}
        onChange={(next) => setState({ ...next, alignmentMode: "custom" })}
      />
    </section>
  );
  const customComposer = (
    <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="grid min-w-0 content-start gap-5">
        <div hidden={mode === "analysis"} className="min-w-0">
          <DerivedCalculateStep state={state} catalog={catalog} onChange={setState} />
        </div>
        {inputsEditor}
        {showAlignment && mode === "formula" ? <Collapsible open={alignmentOpen} onOpenChange={setAlignmentOpen}>
          <CollapsibleTrigger render={<Button type="button" size="sm" variant="outline" />}>
            Alignment and dimensions{publishDiagnostics.align.length ? ` · ${publishDiagnostics.align.length} to resolve` : ""}
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-3">{alignmentEditor}</CollapsibleContent>
        </Collapsible> : null}
      </div>
      <div className="grid min-w-0 content-start gap-3 rounded-lg border bg-card p-3">
        <Tabs value={mode} onValueChange={setMode}>
          <TabsList><TabsTrigger value="formula">Equation preview</TabsTrigger><TabsTrigger value="analysis">Deep analysis</TabsTrigger></TabsList>
          <TabsContent value="formula">{previewPanel}</TabsContent>
          <TabsContent value="analysis" keepMounted>
            <div className="grid gap-3">
              {mode === "analysis" ? <DerivedPreviewPanel step="inputs" stage="calculation" draft={draft} formulaText={state.formulaText} query={previewQuery} status={{ kind: "idle" }} currentFingerprint="" onQueryChange={(next) => { if (next.bucketSeconds !== previewQuery.bucketSeconds) setBucketEdited(true); setPreviewQuery(next); }} onRun={() => {}} onEditStep={editStep} controlsOnly /> : null}
              <EquationAnalysisPanel key={namespaceId} draft={draft} catalog={catalog} query={previewQuery} active={mode === "analysis" && guidedStep !== "review"} onPromote={(candidate, asOutput, context) => {
                const existing = draft.calculations ?? [];
                const slot = Array.from({ length: 8 }, (_, i) => i + 8).find(s => !existing.some(c => c.slot === s));
                if (slot === undefined) { setError("An equation supports at most eight analysis inputs."); return; }
                const calculation = { ...candidate, slot, alias: suggestAlias(candidate.operation.kind === "correlation" ? "correlation" : candidate.operation.output, [...draft.inputs, ...existing].map(i => i.alias)) };
                const source = draft.inputs.find(i => i.slot === candidate.inputSlots[0]);
                const groupBy = context.groupBy.flatMap(label => {
                  const mapping = source?.labelMappings.find(m => m.sourceLabelName === label);
                  const dimension = draft.outputDimensions.find(d => d.id === mapping?.outputDimensionId);
                  return dimension ? [dimension.name] : [];
                });
                if (groupBy.length !== context.groupBy.length) { setError("Map every analysis grouping label to an equation dimension before adding this analysis. Open Alignment and dimensions to configure the mappings."); return; }
                setState(saveCalculation(state, calculation, asOutput));
                setPreviewQuery(q => ({ ...q, timeMode: scalarCalculation(calculation) ? "range" : context.timeMode, groupBy }));
                setMode("formula");
                setMessage(asOutput ? "Analysis selected as equation output. Preview and review before publishing." : `Analysis input ${calculation.alias} added. Use it in the formula.`);
              }} />
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
  const composeSteps: GuidedAuthoringStep[] = [
    {
      id: "derived-compose", label: "Compose", title: definition ? "Compose an equation" : "Choose a calculation",
      description: definition ? "Combine your input names with arithmetic to calculate a value." : undefined,
      blocked: guided && draft.inputs.length < 2
        ? "Choose both metrics to preview your calculation."
        : mode === "analysis"
          ? "Switch to Equation preview to review and publish the arithmetic equation."
          : !draft.inputs.length
            ? "Add a published metric as your first input."
            : publishDiagnostics.inputs[0] ?? publishDiagnostics.calculate[0] ?? publishDiagnostics.align[0] ?? null,
      content: <>
        {!definition && <CalculationPicker value={calculation} onChange={changeCalculation} hasCustomDraft={Boolean(custom)} />}
        {guided ? (
          <EquationBuilder state={state} operation={calculation} catalog={catalog} status={catalogStatus}
            namespace={namespaceSelector} preview={previewPanel} onRetry={() => void catalogQuery.refetch()}
            onChange={next => {
              if (draft.inputs.length < 2 && next.draft.inputs.length === 2) setAutomaticPreview(true);
              setPreset(next);
            }}
            onCustomize={editPresetFormula}
          />
        ) : customComposer}
      </>,
    },
    {
      id: "derived-review",
      label: "Review",
      title: definition ? "Review and save this equation" : "Review and publish this equation",
      description: "Review the equation, its saved analyses, and the version that will be written.",
      blocked: publishDiagnostics.review[0] ?? null,
      content: (
        <div className="grid max-w-5xl gap-3">
          {error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}
          {previewPanel}
          <DerivedReviewStep
            state={state}
            definition={definition ?? null}
            catalog={catalog}
            minimumBucketSeconds={minimumBucket}
            currentFingerprint={fingerprint}
            previewStatus={effectivePreviewStatus}
            publishDiagnostics={publishDiagnostics}
            onChange={setState}
            onEditStep={editStep}
            onReviewSourceUpdate={() => void reviewSourceUpdate()}
          />
        </div>
      ),
    },
  ];
  const guidedStepIndex = guidedStep === "review" ? 1 : 0;

  return (
    <View hasToolbar={false}>
      <ViewHeader
        title={definition ? `Edit ${definition.name}` : "New equation"}
        caption={definition
          ? `current v${definition.currentVersion.version} · revision ${definition.revision}`
          : <span className="hidden sm:inline">Write a custom formula or start with a preset.</span>}
        actions={
          <Button variant="ghost" size="sm" type="button" aria-label="Back to equations" onClick={() => close()}>
            <span className="max-[360px]:hidden">Back to equations</span>
            <span className="min-[360px]:hidden">Equations</span>
          </Button>
        }
      />
      <div className="h-full min-h-0 min-w-0" onKeyDown={(event) => {
        if ((event.target as HTMLElement).closest('[role="dialog"]')) return;
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && (mode === "formula" || guidedStep === "review")) {
          event.preventDefault(); runPreview();
        }
      }}>
      <GuidedAuthoringWorkspace
        wide
        steps={composeSteps}
        currentStep={guidedStepIndex}
        onStepChange={(index) => setGuidedStep(index === 1 ? "review" : "inputs")}
        recipe={!definition && guidedStep !== "review" ? undefined : (
          <>
            <strong>{draft.inputs.length ? draft.inputs.map(({ alias }) => alias).join(" + ") : "No inputs"}</strong>
            <span aria-hidden="true">→</span>
            <span className="font-mono">{state.formulaText || "No formula"}</span>
            <span aria-hidden="true">→</span>
            <span>{draft.outputDimensions.length ? `${draft.outputDimensions.length} dimensions` : "one series"}</span>
            {definition ? <Badge variant={STATUS_TONE[definition.status]}>{definition.status.replace("_", " ")}</Badge> : null}
            {willMint ? <Badge variant="warn">New version</Badge> : null}
          </>
        )}
        status={guidedStep !== "review" ? message ?? "Ready to review equation." : message
          ?? publishBlocked
          ?? readinessQuery.error?.message
          ?? readinessDiagnostics[0]?.message
          ?? (!readinessCurrent || readinessQuery.isFetching ? "Checking server readiness…" : "Ready to publish.")}
        actions={(
          <Button size="sm" type="button" disabled={pending || Boolean(publishBlocked)} onClick={() => void publish()}>
            {publishMutation.isPending ? "Publishing…" : definition ? "Save equation" : "Publish equation"}
          </Button>
        )}
      />
      </div>
      {confirmationDialog}
    </View>
  );
}
