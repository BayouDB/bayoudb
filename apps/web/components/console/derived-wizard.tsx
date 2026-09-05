"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { DerivedMetricStatus } from "@/lib/db/derived";
import { normalizeDerivedDraft, type DerivedMetricDraft } from "@/lib/derived/draft";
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
  returnTo,
  definition,
}: {
  namespaces: Namespace[];
  /**
   * For a new draft, a validated `?namespace=` or the marked default. For an
   * edit, always the definition's persisted namespace.
   */
  initialNamespaceId: string;
  /** A validated relative browser URL to return to, or null for a direct visit. */
  returnTo: string | null;
  definition?: DerivedView | null;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const journey = useFirstRun();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const [state, setState] = useState<DerivedAuthoringState>(() =>
    (definition ? stateFromDraft(draftFromVersion(definition)) : blankDerivedState(initialNamespaceId)));
  const [activeAlignmentSlot, setActiveAlignmentSlot] = useState<number | null>(null);
  const [previewStatus, setPreviewStatus] = useState<PreviewStatus>({ kind: "idle" });
  const [guidedStep, setGuidedStep] = useState<DerivedStepId>(definition ? "calculate" : "inputs");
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
    if (state.draft.inputs.length) {
      const confirmed = await confirm({
        title: "Change namespace and clear the equation?",
        description: "Changing namespace clears the pinned inputs, alignment, and formula because an equation may only read metrics in its own namespace.",
        confirmLabel: "Change namespace",
        variant: "destructive",
      });
      if (!confirmed) return;
    }
    const blank = blankDerivedState(nextNamespaceId);
    setState({
      ...blank,
      draft: {
        ...blank.draft,
        name: state.draft.name,
        description: state.draft.description,
        enabled: state.draft.enabled,
        outputUnit: state.draft.outputUnit,
      },
    });
    setPreviewStatus({ kind: "idle" });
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

  /**
   * What the currently shown preview would have to match to be current.
   *
   * The formula *text* is in here for the calculation stage because an edit
   * that does not yet compile still changes what the operator is looking at,
   * and the table must not claim to reflect it.
   */
  const fingerprint = useMemo(
    () => JSON.stringify({
      stage: "calculation",
      draft: normalizeDerivedDraft(draft),
      formulaText: state.formulaText,
      query: previewQuery,
    }),
    [draft, state.formulaText, previewQuery],
  );

  const validateMutation = useMutation({
    mutationFn: (candidate: DerivedMetricDraft) => api<ValidationResponse>("/api/control/derived/validate", {
      method: "POST",
      body: JSON.stringify({ draft: candidate }),
    }),
  });
  const previewMutation = useMutation({
    mutationFn: (request: { draft: DerivedMetricDraft; stage: "alignment" | "calculation" }) =>
      api<DerivedPreviewResponse>("/api/control/derived/preview", {
        method: "POST",
        body: JSON.stringify({ ...request, query: buildDerivedPreviewQuery(previewQuery) }),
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

  // A live blocker outranks whatever the last request produced: the panel must
  // not offer to re-run a draft that cannot execute.
  const previousPreview = previewStatus.kind === "success"
    ? previewStatus.result
    : previewStatus.kind === "loading" || previewStatus.kind === "error"
      ? previewStatus.previous
      : previewStatus.kind === "blocked"
        ? previewStatus.previous ?? null
        : null;
  const effectivePreviewStatus: PreviewStatus = previewBlockers.length
    ? { kind: "blocked", reasons: previewBlockers, previous: previousPreview }
    : previewStatus;

  async function runPreview() {
    if (previewBlockers.length) return;
    setMessage(null);
    setError(null);
    const candidate = draftForExecution(state, "calculation_preview");
    if (!candidate) {
      // The visible formula does not compile. Previewing the last valid tree
      // would show numbers for an expression that is not on screen.
      return;
    }
    const previous = previewStatus.kind === "success"
      ? previewStatus.result
      : previewStatus.kind === "loading" || previewStatus.kind === "error" ? previewStatus.previous : null;
    setPreviewStatus({ kind: "loading", previous });
    const requested = fingerprint;
    try {
      const result = await previewMutation.mutateAsync({ draft: candidate, stage: "calculation" });
      setPreviewStatus({ kind: "success", result, fingerprint: requested });
    } catch (cause) {
      setPreviewStatus({
        kind: "error",
        message: cause instanceof Error ? cause.message : "Could not preview this draft.",
        fields: cause instanceof ApiRequestError ? cause.fields : undefined,
        previous,
      });
    }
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

  function editStep(step: DerivedStepId) {
    setGuidedStep(step);
  }
  const pending = validateMutation.isPending || previewMutation.isPending || publishMutation.isPending;
  const willMint = definition ? mintsNewVersion(definition.currentVersion, draft) : false;

  const previewPanel = (
    <DerivedPreviewPanel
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
      onRun={() => void runPreview()}
      onEditStep={editStep}
    />
  );

  const showAlignment = draft.inputs.length > 1 || state.alignmentMode === "custom";
  const publishBlocked = (["inputs", "align", "calculate", "review"] as const)
    .flatMap((step) => publishDiagnostics[step])[0] ?? null;

  useEffect(() => {
    if (guidedStep !== "align" || showAlignment) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- removes a stage that no longer exists after an input edit
    setGuidedStep("calculate");
  }, [guidedStep, showAlignment]);

  const guidedSteps: GuidedAuthoringStep[] = [
    {
      id: "derived-inputs",
      label: "Inputs",
      title: draft.inputs.length ? "Choose the metrics this equation reads" : "Add the first metric",
      description: "Each input pins one published metric version. The Base metric shapes the result rows.",
      blocked: publishDiagnostics.inputs[0] ?? null,
      content: (
        <div className="grid max-w-4xl gap-4">
          {message ? <Alert variant="info" role="status"><AlertDescription>{message}</AlertDescription></Alert> : null}
          <div className="grid max-w-sm gap-1">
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
          <DerivedInputsStep
            state={state}
            catalog={catalog}
            catalogStatus={catalogStatus}
            valueDiscoveryRange={previewQuery}
            onChange={setState}
            onRetryCatalog={() => void catalogQuery.refetch()}
          />
          {state.alignmentMode === "automatic" && draft.inputs.length === 1 ? (
            <Alert variant="info">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>Result labels follow the Base metric automatically.</span>
                <Button type="button" size="xs" variant="outline" onClick={() => { setState((currentState) => ({ ...currentState, alignmentMode: "custom" })); setGuidedStep("align"); }}>Customize dimensions</Button>
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      ),
    },
    {
      id: "derived-calculate",
      label: "Formula",
      title: "Write the calculation",
      description: "Use the input names as variables. The formula is compiled locally as you type.",
      blocked: publishDiagnostics.calculate[0] ?? null,
      content: <div className="max-w-4xl"><DerivedCalculateStep state={state} catalog={catalog} onChange={setState} /></div>,
    },
    ...(showAlignment ? [{
      id: "derived-align",
      label: "Align",
      title: "Decide how input labels line up",
      description: "Only the unresolved relationships are decisions; exact matches remain suggestions until confirmed.",
      blocked: publishDiagnostics.align[0] ?? null,
      content: (
        <section aria-label="Input alignment" className="max-w-5xl">
          <DerivedAlignmentStep
            state={state}
            catalog={catalog}
            activeInputSlot={activeAlignmentSlot}
            onActiveInputChange={setActiveAlignmentSlot}
            onChange={(next) => setState({ ...next, alignmentMode: "custom" })}
          />
        </section>
      ),
    } satisfies GuidedAuthoringStep] : []),
    {
      id: "derived-review",
      label: "Review",
      title: definition ? "Review and save this equation" : "Review and publish this equation",
      description: "Run an exact calculation preview when you need it, then confirm the version that will be written.",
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
  const guidedStepIndex = Math.max(0, guidedSteps.findIndex(({ id }) => id === `derived-${guidedStep}`));

  return (
    <View hasToolbar={false}>
      <ViewHeader
        title={definition ? `Edit ${definition.name}` : "New equation"}
        caption={definition
          ? `current v${definition.currentVersion.version} · revision ${definition.revision}`
          : "Combine published metrics with arithmetic"}
        actions={<Button variant="outline" size="sm" type="button" onClick={() => close()}>Back to equations</Button>}
      />
      <GuidedAuthoringWorkspace
        steps={guidedSteps}
        currentStep={guidedStepIndex}
        onStepChange={(index) => setGuidedStep(guidedSteps[index]!.id.replace("derived-", "") as DerivedStepId)}
        recipe={(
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
        status={message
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
      {confirmationDialog}
    </View>
  );
}
