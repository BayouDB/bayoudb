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
import {
  blankDerivedState,
  blockedReason,
  buildDerivedPreviewQuery,
  draftForExecution,
  draftFromVersion,
  initialDerivedPreviewQuery,
  minimumBucketFor,
  mintsNewVersion,
  sourceVersionsFromDefinitions,
  stateFromDraft,
  stepDiagnostics,
  stepOfField,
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
import { Surface, Toolbar, View, ViewHeader } from "./primitives";
import { Wizard, WizardStepBody, WizardWorkspace, type WizardStep } from "./wizard";

export type { DerivedPreviewColumn, DerivedPreviewResponse, DerivedView } from "./derived-types";

/**
 * The four-step derived-metric workspace.
 *
 * This file owns the route calls, the step the operator is on, and preview
 * freshness. Every decision about the *draft* lives in
 * `lib/ui/derived-authoring-model.ts`, and each step's rendering lives in its
 * own component, because dialog focus, pointer geometry, formula autocomplete,
 * preview freshness, and review navigation are five independent state machines
 * that have no business sharing one function body.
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

const STEP_LABELS: Record<DerivedStepId, string> = {
  inputs: "Inputs",
  align: "Align",
  calculate: "Calculate",
  review: "Review & publish",
};

/** Which question each step's preview asks. Inputs has no preview at all. */
const STAGE_OF_STEP: Record<DerivedStepId, "alignment" | "calculation" | null> = {
  inputs: null,
  align: "alignment",
  calculate: "calculation",
  review: "calculation",
};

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
  const [state, setState] = useState<DerivedAuthoringState>(() =>
    (definition ? stateFromDraft(draftFromVersion(definition)) : blankDerivedState(initialNamespaceId)));
  const [current, setCurrent] = useState<DerivedStepId>("inputs");
  const [activeAlignmentSlot, setActiveAlignmentSlot] = useState<number | null>(null);
  const [previewStatus, setPreviewStatus] = useState<PreviewStatus>({ kind: "idle" });
  const [previewOpen, setPreviewOpen] = useState(false);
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
  function changeNamespace(nextNamespaceId: string) {
    if (nextNamespaceId === namespaceId) return;
    if (state.draft.inputs.length) {
      const confirmed = window.confirm(
        "Changing namespace clears the pinned inputs, alignment, and formula, because an equation may only read metrics in its own namespace. Continue?",
      );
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
    setCurrent("inputs");
    setActiveAlignmentSlot(null);
    router.replace(`/metrics/derived/new?namespace=${nextNamespaceId}${returnTo ? `&returnTo=${encodeURIComponent(returnTo)}` : ""}`);
  }

  const { draft } = state;
  const minimumBucket = minimumBucketFor(draft, catalog);
  const publishDiagnostics = stepDiagnostics(state, catalog, "publish");
  const stage = STAGE_OF_STEP[current];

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
      stage,
      draft: normalizeDerivedDraft(draft),
      formulaText: stage === "calculation" ? state.formulaText : null,
      query: previewQuery,
    }),
    [stage, draft, state.formulaText, previewQuery],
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
    if (!stage) return [];
    const mode = stage === "alignment" ? "alignment_preview" : "calculation_preview";
    const diagnostics = stepDiagnostics(state, catalog, mode);
    return (["inputs", "align", "calculate", "review"] as const).flatMap((step) =>
      diagnostics[step].map((message) => ({ step, field: step, message })));
  }, [stage, state, catalog]);

  // A live blocker outranks whatever the last request produced: the panel must
  // not offer to re-run a draft that cannot execute.
  const effectivePreviewStatus: PreviewStatus = previewBlockers.length
    ? { kind: "blocked", reasons: previewBlockers }
    : previewStatus;

  async function runPreview() {
    if (!stage || previewBlockers.length) return;
    setMessage(null);
    setError(null);
    const candidate = draftForExecution(state, stage === "alignment" ? "alignment_preview" : "calculation_preview");
    if (!candidate) {
      // The visible formula does not compile. Previewing the last valid tree
      // would show numbers for an expression that is not on screen.
      setCurrent("calculate");
      return;
    }
    const previous = previewStatus.kind === "success"
      ? previewStatus.result
      : previewStatus.kind === "loading" || previewStatus.kind === "error" ? previewStatus.previous : null;
    setPreviewStatus({ kind: "loading", previous });
    const requested = fingerprint;
    try {
      const result = await previewMutation.mutateAsync({ draft: candidate, stage });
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
      setCurrent("calculate");
      setError(state.formulaCompilation.ok ? null : state.formulaCompilation.message);
      return;
    }
    try {
      const validation = await validateMutation.mutateAsync(candidate);
      if (validation.diagnostics.length) {
        setError(validation.diagnostics.map(({ field, message: text }) => `${field}: ${text}`).join("; "));
        setCurrent(stepOfField(validation.diagnostics[0]!.field));
        return;
      }
      const result = await publishMutation.mutateAsync(candidate);
      setMessage(result.versionCreated
        ? `Published as version v${result.version}.`
        : "Saved; no new version was needed.");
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
      setPreviewStatus({ kind: "idle" });
      setCurrent("inputs");
      setActiveAlignmentSlot(result.changedSlots[0] ?? null);
      setMessage(result.changedSlots.length
        ? `Re-pinned ${result.changedSlots.length} input(s). Review the affected inputs and reconnect alignment.`
        : "Every input is already pinned to its source's current version.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not review the source update.");
    }
  }

  function editStep(step: DerivedStepId) {
    setCurrent(step);
  }

  const steps: WizardStep[] = (["inputs", "align", "calculate", "review"] as const)
    .filter((id) => id !== "align" || state.alignmentMode === "custom" || draft.inputs.length > 1)
    .map((id) => ({
      id,
      label: STEP_LABELS[id],
      blocked: blockedReason(publishDiagnostics, id),
    }));
  const stepIndex = steps.findIndex((step) => step.id === current);
  const pending = validateMutation.isPending || previewMutation.isPending || publishMutation.isPending;
  const willMint = definition ? mintsNewVersion(definition.currentVersion, draft) : false;

  const previewPanel = stage ? (
    <DerivedPreviewPanel
      step={current}
      stage={stage}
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
  ) : null;

  const body = (
    <>
      {error ? <Alert variant="danger" role="alert" className="mb-3"><AlertDescription>{error}</AlertDescription></Alert> : null}
      {current === "inputs" ? (<>
        <DerivedInputsStep
          state={state}
          catalog={catalog}
          catalogStatus={catalogStatus}
          valueDiscoveryRange={previewQuery}
          onChange={setState}
          onRetryCatalog={() => void catalogQuery.refetch()}
        />
        {state.alignmentMode === "automatic" && draft.inputs.length === 1 ? (
          <Alert variant="info" className="mt-3">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>Automatic alignment: every Base metric label becomes a same-named output dimension.</span>
              <Button type="button" size="xs" variant="outline" onClick={() => {
                setState((currentState) => ({ ...currentState, alignmentMode: "custom" }));
                setCurrent("align");
              }}>Customize dimensions</Button>
            </AlertDescription>
          </Alert>
        ) : null}
      </>) : null}
      {current === "align" ? (
        <DerivedAlignmentStep
          state={state}
          catalog={catalog}
          activeInputSlot={activeAlignmentSlot}
          onActiveInputChange={setActiveAlignmentSlot}
          onChange={(next) => setState({ ...next, alignmentMode: "custom" })}
        />
      ) : null}
      {current === "calculate" ? (
        <DerivedCalculateStep state={state} catalog={catalog} onChange={setState} />
      ) : null}
      {current === "review" ? (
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
      ) : null}
    </>
  );

  const lede: Record<DerivedStepId, string> = {
    inputs: "Pin the published metric versions this equation reads. The base metric decides which buckets and label combinations appear.",
    align: "Connect the Base metric labels to result dimensions, then connect every other input to them.",
    calculate: "Write the calculation using the names you gave the inputs.",
    review: "Everything this version will retain, exactly as it will be published.",
  };

  return (
    <View>
      <ViewHeader
        title={definition ? `Edit ${definition.name}` : "New equation"}
        caption={definition
          ? `current v${definition.currentVersion.version} · revision ${definition.revision}`
          : "Combine published metrics with arithmetic"}
        actions={<Button variant="outline" size="sm" type="button" onClick={() => close()}>Back to equations</Button>}
      />
      <Toolbar>
        <Label htmlFor="derived-namespace">Namespace</Label>
        <Select
          items={namespaces.map((item) => ({ value: item.id, label: item.name }))}
          value={namespaceId}
          // A published derived metric is namespace-immutable, so on an edit the
          // control is present but inert and says why rather than disappearing.
          disabled={Boolean(definition)}
          onValueChange={(value) => { if (value) changeNamespace(value); }}
        >
          <SelectTrigger
            id="derived-namespace"
            size="sm"
            title={definition ? "Published equations cannot move between namespaces" : undefined}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {namespaces.map((item) => (
              <SelectItem key={`namespace:${item.id}`} value={item.id}>{item.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {definition ? (
          <span className="text-muted-foreground">Published equations cannot move between namespaces</span>
        ) : null}
        {definition ? <Badge variant={STATUS_TONE[definition.status]}>{definition.status.replace("_", " ")}</Badge> : null}
        {willMint ? <Badge variant="warn">New version required</Badge> : null}
        {minimumBucket ? <span>Minimum bucket <strong className="font-mono tabular-nums">{minimumBucket}s</strong></span> : null}
        <span className="ml-auto" />
        {message ? <span role="status">{message}</span> : <span className="text-muted-foreground">Preview and publishing run against the same server rules.</span>}
      </Toolbar>
      <Surface label="Equation authoring wizard">
        <Wizard
          steps={steps}
          current={current}
          onStep={(id) => setCurrent(id as DerivedStepId)}
          status={steps[stepIndex]?.blocked ?? (current === "review" ? "Publishing writes an immutable version." : "Ready to continue.")}
          back={stepIndex > 0
            ? <Button variant="outline" size="sm" type="button" onClick={() => setCurrent(steps[stepIndex - 1]!.id as DerivedStepId)}>Back</Button>
            : undefined}
          next={stepIndex < steps.length - 1
            ? (
              <Button
                size="sm"
                type="button"
                disabled={Boolean(steps[stepIndex]?.blocked)}
                onClick={() => setCurrent(steps[stepIndex + 1]!.id as DerivedStepId)}
              >
                Continue
              </Button>
            )
            : undefined}
          commit={current === "review"
            ? (
              <Button size="sm" type="button" disabled={pending || Boolean(blockedReason(publishDiagnostics, "review"))} onClick={() => void publish()}>
                {publishMutation.isPending ? "Publishing…" : definition ? "Save equation" : "Publish equation"}
              </Button>
            )
            : undefined}
        >
          {previewPanel ? (
            <WizardWorkspace preview={previewPanel} previewOpen={previewOpen} onPreviewOpenChange={setPreviewOpen}>
              <WizardStepBody full lede={lede[current]}>{body}</WizardStepBody>
            </WizardWorkspace>
          ) : (
            <WizardStepBody full lede={lede[current]}>{body}</WizardStepBody>
          )}
        </Wizard>
      </Surface>
    </View>
  );
}
