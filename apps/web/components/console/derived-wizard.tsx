"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useMemo, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldDescription, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { DerivedMetricAuthoringView, DerivedMetricStatus } from "@/lib/db/derived";
import type { DerivedAggregation } from "@/lib/db/metadata-types";
import type { DerivedMetricDraft } from "@/lib/derived/draft";
import {
  addDimension,
  addFilter,
  addInput,
  aggregationsFor,
  alignmentOf,
  appendFormulaToken,
  applyTemplate,
  blankDerivedState,
  blockedReason,
  broadcastDimension,
  buildDerivedPreviewQuery,
  chooseDriver,
  clearFormula,
  confirmAggregation,
  confirmDimension,
  DERIVED_TEMPLATES,
  draftFromVersion,
  initialDerivedPreviewQuery,
  matchDimension,
  minimumBucketFor,
  mintsNewVersion,
  omissionText,
  readableFormula,
  removeDimension,
  removeFilter,
  removeInput,
  removeLastFormulaToken,
  renameDimension,
  repinInput,
  rolledUpLabels,
  setAggregation,
  setAlias,
  setDescription,
  setFilter,
  setMissingPolicy,
  setName,
  setOutputUnit,
  setPercentileLevel,
  sourceVersionsFromDefinitions,
  stateFromDraft,
  stepDiagnostics,
  suggestedSourceLabel,
  type DerivedAuthoringState,
  type DerivedPreviewQueryState,
  type DerivedSourceVersion,
  type DerivedStepId,
  type DerivedTemplateId,
} from "@/lib/ui/derived-authoring-model";

import { api, type Definition } from "./api";
import { Surface, Toolbar, View, ViewHeader } from "./primitives";
import { Wizard, WizardStepBody, type WizardStep } from "./wizard";

/**
 * The four-step derived-metric wizard.
 *
 * Every decision lives in `lib/ui/derived-authoring-model.ts`; this file is the
 * rendering of that model plus the four server calls it needs. Nothing here
 * shows SQL, and nothing here asks an operator to type an identifier: sources,
 * versions, dimensions, and formula terms are all chosen from what the server
 * already knows.
 */

/** A derived authoring view as it crosses the wire, where dates are strings. */
export type DerivedView = Omit<DerivedMetricAuthoringView, "deletedAt" | "createdAt" | "updatedAt"> & {
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DerivedPreviewColumn = {
  slot: number;
  alias: string;
  alignmentByDimension: Record<string, "match" | "broadcast">;
};

export type DerivedPreviewResponse = {
  columns: DerivedPreviewColumn[];
  rows: {
    bucket: string;
    labels: Record<string, string>;
    inputs: { slot: number; value: number | null }[];
    value: number | null;
    omissionReason: "missing_input" | "division_by_zero" | null;
  }[];
  coverage: {
    driverRows: number;
    outputRows: number;
    byInput: Record<string, { presentRows: number; totalDriverRows: number }>;
  };
};

type ValidationResponse = {
  diagnostics: { field: string; message: string }[];
  formulaSummary: string;
  minimumGranularitySeconds: number;
};

const AGGREGATION_LABELS: Record<DerivedAggregation, string> = {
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

function KeyValueList({ children }: { children: React.ReactNode }) {
  return <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs [&_dd]:min-w-0 [&_dt]:whitespace-nowrap [&_dt]:text-muted-foreground">{children}</dl>;
}

function PreviewTable({
  preview,
  draft,
  emptyHint,
}: {
  preview: DerivedPreviewResponse | null;
  draft: DerivedMetricDraft;
  emptyHint: string;
}) {
  if (!preview) return <Alert variant="warn"><AlertDescription>{emptyHint}</AlertDescription></Alert>;
  if (!preview.rows.length) {
    return <Alert role="status"><AlertDescription>The selected range produced no driver rows.</AlertDescription></Alert>;
  }
  return (
    <Table aria-label="Derived preview" className="text-xs">
      <TableHeader>
        <TableRow>
          <TableHead>Bucket</TableHead>
          {draft.outputDimensions.map((dimension) => <TableHead key={dimension.id}>{dimension.name}</TableHead>)}
          {preview.columns.map((column) => (
            <TableHead key={column.slot}>
              {column.alias}
              {Object.entries(column.alignmentByDimension).length ? (
                <span className="ml-1 text-muted-foreground">
                  ({Object.entries(column.alignmentByDimension).map(([name, alignment]) => `${name}: ${alignment}`).join(", ")})
                </span>
              ) : <span className="ml-1 text-muted-foreground">(driver)</span>}
            </TableHead>
          ))}
          <TableHead>Value</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {preview.rows.map((row, index) => (
          <TableRow key={`${row.bucket}-${index}`}>
            <TableCell>{row.bucket}</TableCell>
            {draft.outputDimensions.map((dimension) => <TableCell key={dimension.id}>{row.labels[dimension.name] ?? "—"}</TableCell>)}
            {preview.columns.map((column) => {
              const value = row.inputs.find((input) => input.slot === column.slot)?.value ?? null;
              return <TableCell key={column.slot}>{value === null ? "missing" : value}</TableCell>;
            })}
            <TableCell>{row.value === null ? omissionText(row.omissionReason) ?? "omitted" : row.value}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function DerivedWizard({
  definition,
  onClose,
}: {
  definition?: DerivedView | null;
  onClose: () => void;
}) {
  const [state, setState] = useState<DerivedAuthoringState>(() =>
    (definition ? stateFromDraft(draftFromVersion(definition)) : blankDerivedState()));
  const [current, setCurrent] = useState<DerivedStepId>("inputs");
  const [pickedDefinitionId, setPickedDefinitionId] = useState("");
  const [pickedVersionId, setPickedVersionId] = useState("");
  const [constantText, setConstantText] = useState("");
  const [templateSlots, setTemplateSlots] = useState<Record<string, string>>({});
  const [template, setTemplate] = useState<DerivedTemplateId>("error_share");
  const [preview, setPreview] = useState<DerivedPreviewResponse | null>(null);
  const [serverDiagnostics, setServerDiagnostics] = useState<ValidationResponse["diagnostics"]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewQuery, setPreviewQuery] = useState<DerivedPreviewQueryState>(() =>
    initialDerivedPreviewQuery(definition ? draftFromVersion(definition) : blankDerivedState().draft, []));
  const [bucketEdited, setBucketEdited] = useState(false);
  const [groupEdited, setGroupEdited] = useState(false);

  const catalogQuery = useQuery({
    queryKey: ["control", "definitions", "history"],
    queryFn: ({ signal }) => api<{ definitions: Definition[] }>("/api/control/definitions?history=true", { signal }),
  });
  const catalog = useMemo(
    () => sourceVersionsFromDefinitions(catalogQuery.data?.definitions ?? []),
    [catalogQuery.data],
  );
  const catalogDefinitions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const source of catalog) seen.set(source.definitionId, source.definitionName);
    return [...seen].map(([id, name]) => ({ id, name }));
  }, [catalog]);
  const pickedVersions = catalog.filter(({ definitionId }) => definitionId === pickedDefinitionId);
  const picked = pickedVersions.find(({ sourceMetricVersionId }) => sourceMetricVersionId === pickedVersionId)
    ?? pickedVersions.find(({ isCurrent }) => isCurrent);

  const { draft } = state;
  const driver = draft.inputs.find(({ slot }) => slot === draft.driverSlot);
  const driverSource = driver && catalog.find((s) => s.sourceMetricVersionId === driver.sourceMetricVersionId);
  const minimumBucket = minimumBucketFor(draft, catalog);
  const diagnostics = stepDiagnostics(state, catalog);
  const formula = readableFormula(draft);

  // Keep the preview question aligned with the draft until the operator takes
  // it over. Render-time under an equality guard, the same pattern the metric
  // wizard uses to adjust state when its inputs change.
  if (!bucketEdited && minimumBucket && previewQuery.bucketSeconds !== String(minimumBucket)) {
    setPreviewQuery({ ...previewQuery, bucketSeconds: String(minimumBucket) });
  }
  const dimensionNames = draft.outputDimensions.map(({ name }) => name);
  if (!groupEdited && JSON.stringify(previewQuery.groupBy) !== JSON.stringify(dimensionNames)) {
    setPreviewQuery({ ...previewQuery, groupBy: dimensionNames });
  }

  const validateMutation = useMutation({
    mutationFn: () => api<ValidationResponse>("/api/control/derived/validate", {
      method: "POST",
      body: JSON.stringify({ draft }),
    }),
  });
  const previewMutation = useMutation({
    mutationFn: () => api<DerivedPreviewResponse>("/api/control/derived/preview", {
      method: "POST",
      body: JSON.stringify({ draft, query: buildDerivedPreviewQuery(previewQuery) }),
    }),
  });
  const publishMutation = useMutation({
    mutationFn: () => (definition
      ? api<{ version: number; versionCreated: boolean }>(`/api/control/derived/${definition.definitionId}`, {
        method: "PATCH",
        body: JSON.stringify({ ...draft, revision: definition.revision }),
      })
      : api<{ version: number; versionCreated: boolean }>("/api/control/derived", {
        method: "POST",
        body: JSON.stringify(draft),
      })),
  });
  const reviewMutation = useMutation({
    mutationFn: () => api<{ draft: DerivedMetricDraft; changedSlots: number[] }>(
      `/api/control/derived/${definition!.definitionId}/review-source-update`,
      { method: "POST", body: JSON.stringify({ revision: definition!.revision }) },
    ),
  });

  /** The server is the authority; a local diagnostic only saves a round trip. */
  async function runValidation(): Promise<boolean> {
    setError(null);
    try {
      const result = await validateMutation.mutateAsync();
      setServerDiagnostics(result.diagnostics);
      return result.diagnostics.length === 0;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not validate this draft.");
      return false;
    }
  }

  async function runPreview() {
    setMessage(null);
    if (!(await runValidation())) return;
    try {
      setPreview(await previewMutation.mutateAsync());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not preview this draft.");
    }
  }

  async function publish() {
    setMessage(null);
    if (!(await runValidation())) return;
    try {
      const result = await publishMutation.mutateAsync();
      setMessage(result.versionCreated
        ? `Published as version v${result.version}.`
        : "Saved; no new version was needed.");
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not publish this derived metric.");
    }
  }

  async function reviewSourceUpdate() {
    setMessage(null);
    setError(null);
    try {
      const result = await reviewMutation.mutateAsync();
      setState(stateFromDraft(result.draft));
      setPreview(null);
      setServerDiagnostics([]);
      setCurrent("inputs");
      setMessage(result.changedSlots.length
        ? `Re-pinned ${result.changedSlots.length} input(s) onto their current source versions. Confirm each aggregate and alignment again.`
        : "Every input is already pinned to its source's current version.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not review the source update.");
    }
  }

  const steps: WizardStep[] = (["inputs", "align", "calculate", "review"] as const).map((id) => ({
    id,
    label: STEP_LABELS[id],
    blocked: blockedReason(diagnostics, id),
  }));
  const stepIndex = steps.findIndex((step) => step.id === current);
  const pending = validateMutation.isPending || previewMutation.isPending || publishMutation.isPending;
  const willMint = definition ? mintsNewVersion(definition.currentVersion, draft) : false;

  function sourceFor(slot: number): DerivedSourceVersion | undefined {
    const input = draft.inputs.find((candidate) => candidate.slot === slot);
    return input && catalog.find((source) => source.sourceMetricVersionId === input.sourceMetricVersionId);
  }

  /**
   * The preview question, with the same range, bucket, grouping, and filter
   * controls the query browser offers. It starts from the draft's own defaults
   * and stops tracking them the moment the operator answers differently.
   */
  function previewPanel(hint: string, extra?: React.ReactNode) {
    return (
      <>
        <div className="flex flex-wrap items-end gap-2">
          <Field className="gap-1">
            <FieldLabel htmlFor="preview-from" className="text-xs">From (local time)</FieldLabel>
            <Input id="preview-from" type="datetime-local" className="h-7 text-xs" value={previewQuery.fromLocal} onChange={(event) => setPreviewQuery({ ...previewQuery, fromLocal: event.target.value })} />
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor="preview-to" className="text-xs">To (local time)</FieldLabel>
            <Input id="preview-to" type="datetime-local" className="h-7 text-xs" value={previewQuery.toLocal} onChange={(event) => setPreviewQuery({ ...previewQuery, toLocal: event.target.value })} />
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor="preview-bucket" className="text-xs">Bucket (seconds)</FieldLabel>
            <Input
              id="preview-bucket"
              className="h-7 w-24 text-xs"
              inputMode="numeric"
              value={previewQuery.bucketSeconds}
              onChange={(event) => { setBucketEdited(true); setPreviewQuery({ ...previewQuery, bucketSeconds: event.target.value }); }}
            />
          </Field>
          {draft.outputDimensions.map((dimension) => (
            <div key={dimension.id} className="flex items-center gap-1">
              <Checkbox
                id={`group-${dimension.id}`}
                aria-label={`Group preview by ${dimension.name}`}
                checked={previewQuery.groupBy.includes(dimension.name)}
                onCheckedChange={(checked) => {
                  setGroupEdited(true);
                  setPreviewQuery({
                    ...previewQuery,
                    groupBy: checked
                      ? [...previewQuery.groupBy, dimension.name]
                      : previewQuery.groupBy.filter((name) => name !== dimension.name),
                  });
                }}
              />
              <FieldLabel htmlFor={`group-${dimension.id}`} className="text-xs">{dimension.name}</FieldLabel>
            </div>
          ))}
          <Button variant="outline" size="xs" type="button" disabled={pending} onClick={() => void runPreview()}>
            {previewMutation.isPending ? "Previewing…" : "Run preview"}
          </Button>
          {extra}
        </div>
        {previewQuery.filters.map((filter, index) => (
          <div key={index} className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs">{filter.label}</span>
            <Input
              aria-label={`Preview filter ${index + 1} values`}
              className="h-7 w-52 text-xs"
              value={filter.values}
              onChange={(event) => setPreviewQuery({
                ...previewQuery,
                filters: previewQuery.filters.map((existing, position) => (position === index ? { ...existing, values: event.target.value } : existing)),
              })}
            />
            <Button
              variant="outline"
              size="xs"
              type="button"
              onClick={() => setPreviewQuery({ ...previewQuery, filters: previewQuery.filters.filter((_, position) => position !== index) })}
            >
              Remove preview filter {index + 1}
            </Button>
          </div>
        ))}
        <div className="flex flex-wrap gap-1">
          {draft.outputDimensions
            .filter((dimension) => !previewQuery.filters.some((filter) => filter.label === dimension.name))
            .map((dimension) => (
              <Button
                key={dimension.id}
                variant="outline"
                size="xs"
                type="button"
                onClick={() => setPreviewQuery({ ...previewQuery, filters: [...previewQuery.filters, { label: dimension.name, op: "in", values: "" }] })}
              >
                Filter preview by {dimension.name}
              </Button>
            ))}
        </div>
        <PreviewTable preview={preview} draft={draft} emptyHint={hint} />
      </>
    );
  }

  return (
    <View>
      <ViewHeader
        title={definition ? `Edit ${definition.name}` : "New derived metric"}
        caption={definition
          ? `current v${definition.currentVersion.version} · revision ${definition.revision}`
          : "Combine published metrics with arithmetic"}
        actions={<Button variant="outline" size="sm" type="button" onClick={onClose}>Back to derived metrics</Button>}
      />
      <Toolbar>
        {definition ? <Badge variant={STATUS_TONE[definition.status]}>{definition.status.replace("_", " ")}</Badge> : null}
        {willMint ? <Badge variant="warn">New version required</Badge> : null}
        {minimumBucket ? <span>Minimum bucket <strong className="font-mono tabular-nums">{minimumBucket}s</strong></span> : null}
        <span className="ml-auto" />
        {message ? <span role="status">{message}</span> : <span className="text-muted-foreground">Validation and preview run against the same server rules as publishing.</span>}
      </Toolbar>
      <Surface label="Derived metric authoring wizard">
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
              <Button size="sm" type="button" disabled={pending || Boolean(steps[3]?.blocked)} onClick={() => void publish()}>
                {publishMutation.isPending ? "Publishing…" : definition ? "Save derived metric" : "Publish derived metric"}
              </Button>
            )
            : undefined}
        >
          {error ? <Alert variant="danger" className="m-4"><AlertDescription>{error}</AlertDescription></Alert> : null}
          {serverDiagnostics.length ? (
            <Alert variant="danger" className="m-4">
              <AlertDescription>
                <ul>{serverDiagnostics.map((diagnostic, index) => <li key={index}>{diagnostic.field}: {diagnostic.message}</li>)}</ul>
              </AlertDescription>
            </Alert>
          ) : null}

          {current === "inputs" ? (
            <WizardStepBody full lede="Pin the published metric versions this derived metric reads, and choose which one owns the rows.">
              <div className="flex flex-wrap items-end gap-2">
                <Field className="gap-1">
                  <FieldLabel htmlFor="derived-source" className="text-xs">Metric</FieldLabel>
                  <Select
                    items={catalogDefinitions.map(({ id, name }) => ({ value: id, label: name }))}
                    value={pickedDefinitionId}
                    onValueChange={(value) => {
                      if (typeof value !== "string") return;
                      setPickedDefinitionId(value);
                      setPickedVersionId(catalog.find((source) => source.definitionId === value && source.isCurrent)?.sourceMetricVersionId ?? "");
                    }}
                  >
                    <SelectTrigger id="derived-source" size="sm"><SelectValue placeholder="Choose a metric" /></SelectTrigger>
                    <SelectContent>
                      {catalogDefinitions.map(({ id, name }) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </Field>
                <Field className="gap-1">
                  <FieldLabel htmlFor="derived-source-version" className="text-xs">Version</FieldLabel>
                  <Select
                    items={pickedVersions.map((source) => ({ value: source.sourceMetricVersionId, label: `v${source.version}` }))}
                    value={picked?.sourceMetricVersionId ?? ""}
                    onValueChange={(value) => { if (typeof value === "string") setPickedVersionId(value); }}
                  >
                    <SelectTrigger id="derived-source-version" size="sm"><SelectValue placeholder="Current" /></SelectTrigger>
                    <SelectContent>
                      {pickedVersions.map((source) => (
                        <SelectItem key={source.sourceMetricVersionId} value={source.sourceMetricVersionId}>
                          v{source.version}{source.isCurrent ? " (current)" : ""} · {source.granularitySeconds}s · {source.valueType}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Button
                  size="sm"
                  type="button"
                  disabled={!picked}
                  onClick={() => { if (picked) setState(addInput(state, picked)); }}
                >
                  Add input
                </Button>
              </div>

              {draft.inputs.map((input, position) => {
                const source = sourceFor(input.slot);
                const isDriver = input.slot === draft.driverSlot;
                return (
                  <div key={input.slot} className="grid gap-2 rounded-lg border p-3">
                    <div className="flex flex-wrap items-end gap-2">
                      <Field className="gap-1">
                        <FieldLabel htmlFor={`alias-${input.slot}`} className="text-xs">Input {position + 1} name</FieldLabel>
                        <Input id={`alias-${input.slot}`} className="h-7 w-40 text-xs" value={input.alias} onChange={(event) => setState(setAlias(state, input.slot, event.target.value))} />
                      </Field>
                      <span className="text-xs text-muted-foreground">
                        {source ? `${source.definitionName} v${source.version} · ${source.granularitySeconds}s · ${source.valueType}` : "pinned version is not in the catalog"}
                      </span>
                      {isDriver
                        ? <Badge variant="info">Driver</Badge>
                        : (
                          <Button variant="outline" size="xs" type="button" onClick={() => setState(chooseDriver(state, input.slot))}>
                            Use {input.alias} as driver
                          </Button>
                        )}
                      <Button variant="outline" size="xs" type="button" disabled={!picked} onClick={() => { if (picked) setState(repinInput(state, input.slot, picked)); }}>
                        Re-pin to selected version
                      </Button>
                      <Button variant="destructive" size="xs" type="button" onClick={() => setState(removeInput(state, input.slot))}>
                        Remove {input.alias}
                      </Button>
                    </div>

                    <div className="flex flex-wrap items-end gap-2">
                      <Field className="gap-1">
                        <FieldLabel htmlFor={`aggregate-${input.slot}`} className="text-xs">{input.alias} aggregate</FieldLabel>
                        <Select
                          items={aggregationsFor(source?.valueType ?? "numeric").map((aggregation) => ({ value: aggregation, label: AGGREGATION_LABELS[aggregation] }))}
                          value={input.aggregation}
                          onValueChange={(value) => { if (typeof value === "string") setState(setAggregation(state, input.slot, value as DerivedAggregation)); }}
                        >
                          <SelectTrigger id={`aggregate-${input.slot}`} size="sm"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {aggregationsFor(source?.valueType ?? "numeric").map((aggregation) => (
                              <SelectItem key={aggregation} value={aggregation}>{AGGREGATION_LABELS[aggregation]}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                      {input.aggregation === "percentile" ? (
                        <Field className="gap-1">
                          <FieldLabel htmlFor={`percentile-${input.slot}`} className="text-xs">{input.alias} percentile level</FieldLabel>
                          <Input
                            id={`percentile-${input.slot}`}
                            className="h-7 w-24 text-xs"
                            inputMode="decimal"
                            value={input.percentileLevel === null ? "" : String(input.percentileLevel)}
                            onChange={(event) => setState(setPercentileLevel(state, input.slot, event.target.value === "" ? null : Number(event.target.value)))}
                          />
                        </Field>
                      ) : null}
                      <ToggleGroup
                        aria-label={`${input.alias} missing value policy`}
                        value={[input.missingPolicy]}
                        onValueChange={([next]) => { if (next === "omit" || next === "zero") setState(setMissingPolicy(state, input.slot, next)); }}
                        size="sm"
                        variant="outline"
                        spacing={0}
                      >
                        <ToggleGroupItem value="omit">Omit the row</ToggleGroupItem>
                        <ToggleGroupItem value="zero">Treat as zero</ToggleGroupItem>
                      </ToggleGroup>
                      <div className="flex items-center gap-2">
                        {/* The visible label carries the alias because a
                            checkbox bound to a `<label for>` takes its
                            accessible name from that label — with several
                            inputs on screen, "is the right aggregate" alone
                            would name every one of them identically. */}
                        <Checkbox
                          id={`confirm-${input.slot}`}
                          checked={input.aggregationConfirmed}
                          onCheckedChange={(checked) => setState(confirmAggregation(state, input.slot, Boolean(checked)))}
                        />
                        <FieldLabel htmlFor={`confirm-${input.slot}`} className="text-xs">
                          Confirm the {input.alias} aggregate: {AGGREGATION_LABELS[input.aggregation]}
                        </FieldLabel>
                      </div>
                    </div>

                    <div className="grid gap-1">
                      <FieldTitle className="text-xs">Filters on this input only</FieldTitle>
                      {input.filters.map((filter, index) => (
                        <div key={index} className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs">{filter.label}</span>
                          <ToggleGroup
                            aria-label={`${input.alias} filter ${index + 1} operator`}
                            value={[filter.op]}
                            onValueChange={([next]) => {
                              if (next === "in" || next === "not_in" || next === "not_like") setState(setFilter(state, input.slot, index, { op: next }));
                            }}
                            size="sm"
                            variant="outline"
                            spacing={0}
                          >
                            <ToggleGroupItem value="in">is</ToggleGroupItem>
                            <ToggleGroupItem value="not_in">is not</ToggleGroupItem>
                            <ToggleGroupItem value="not_like">does not look like</ToggleGroupItem>
                          </ToggleGroup>
                          <Input
                            aria-label={`${input.alias} filter ${index + 1} values`}
                            className="h-7 w-52 text-xs"
                            value={filter.values.join(", ")}
                            onChange={(event) => setState(setFilter(state, input.slot, index, {
                              values: [...new Set(event.target.value.split(",").map((value) => value.trim()).filter(Boolean))],
                            }))}
                          />
                          <Button variant="outline" size="xs" type="button" onClick={() => setState(removeFilter(state, input.slot, index))}>
                            Remove {input.alias} filter {index + 1}
                          </Button>
                        </div>
                      ))}
                      <div className="flex flex-wrap gap-1">
                        {(source?.labels ?? []).map((label) => (
                          <Button key={label} variant="outline" size="xs" type="button" onClick={() => setState(addFilter(state, input.slot, label))}>
                            Filter {input.alias} by {label}
                          </Button>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
              {draft.inputs.length ? null : <FieldDescription>A derived metric reads two to eight pinned inputs.</FieldDescription>}
            </WizardStepBody>
          ) : null}

          {current === "align" ? (
            <WizardStepBody full lede="Name the dimensions the driver supplies, then say how every other input lines up with them.">
              <div className="grid gap-1">
                <FieldTitle className="text-xs">Dimensions from {driver?.alias ?? "the driver"}</FieldTitle>
                <div className="flex flex-wrap gap-1">
                  {(driverSource?.labels ?? [])
                    .filter((label) => !draft.outputDimensions.some((dimension) => dimension.driverSourceLabelName === label))
                    .map((label) => (
                      <Button
                        key={label}
                        variant="outline"
                        size="xs"
                        type="button"
                        onClick={() => setState(addDimension(state, label, label, () => crypto.randomUUID()))}
                      >
                        Add dimension {label}
                      </Button>
                    ))}
                  {driverSource?.labels.length ? null : <span className="text-xs text-muted-foreground">This driver declares no labels, so the output has no dimensions.</span>}
                </div>
              </div>

              {draft.outputDimensions.map((dimension, position) => (
                <div key={dimension.id} className="grid gap-2 rounded-lg border p-3">
                  <div className="flex flex-wrap items-end gap-2">
                    <Field className="gap-1">
                      <FieldLabel htmlFor={`dimension-${dimension.id}`} className="text-xs">Dimension {position + 1} name</FieldLabel>
                      <Input id={`dimension-${dimension.id}`} className="h-7 w-40 text-xs" value={dimension.name} onChange={(event) => setState(renameDimension(state, dimension.id, event.target.value))} />
                    </Field>
                    <span className="text-xs text-muted-foreground">from {driver?.alias} label <code>{dimension.driverSourceLabelName ?? "—"}</code></span>
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id={`confirm-dimension-${dimension.id}`}
                        checked={dimension.driverMappingConfirmed}
                        onCheckedChange={(checked) => setState(confirmDimension(state, dimension.id, Boolean(checked)))}
                      />
                      <FieldLabel htmlFor={`confirm-dimension-${dimension.id}`} className="text-xs">
                        Confirm dimension {dimension.name}: this is the right driver label
                      </FieldLabel>
                    </div>
                    <Button variant="outline" size="xs" type="button" onClick={() => setState(removeDimension(state, dimension.id))}>
                      Remove dimension {dimension.name}
                    </Button>
                  </div>

                  {draft.inputs.filter(({ slot }) => slot !== draft.driverSlot).map((input) => {
                    const labels = sourceFor(input.slot)?.labels ?? [];
                    const alignment = alignmentOf(draft, input.slot, dimension.id);
                    const suggestion = suggestedSourceLabel(dimension.name, labels);
                    return (
                      <div key={input.slot} className="flex flex-wrap items-center gap-2 text-xs">
                        <strong>{input.alias}</strong>
                        {alignment.kind === "match" ? <Badge variant="ok">matched on {alignment.sourceLabelName}</Badge> : null}
                        {alignment.kind === "broadcast" ? <Badge variant="info">broadcast</Badge> : null}
                        {alignment.kind === "unanswered" ? <Badge variant="warn">unanswered</Badge> : null}
                        {suggestion && alignment.kind !== "match"
                          ? <span className="text-muted-foreground">suggested: {suggestion}</span>
                          : null}
                        {labels.map((label) => (
                          <Button
                            key={label}
                            variant="outline"
                            size="xs"
                            type="button"
                            onClick={() => setState(matchDimension(state, input.slot, dimension.id, label))}
                          >
                            Match {input.alias} {label} to {dimension.name}
                          </Button>
                        ))}
                        <Button variant="outline" size="xs" type="button" onClick={() => setState(broadcastDimension(state, input.slot, dimension.id))}>
                          Use one value for every {dimension.name}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              ))}

              <div className="grid gap-1">
                <FieldTitle className="text-xs">Labels no dimension consumes</FieldTitle>
                {draft.inputs.map((input) => {
                  const rolled = rolledUpLabels(draft, input.slot, sourceFor(input.slot)?.labels ?? []);
                  return (
                    <span key={input.slot} className="text-xs">
                      {input.alias}: {rolled.length ? `${rolled.join(", ")} — rolled up` : "none"}
                    </span>
                  );
                })}
              </div>

              {previewPanel("Run preview to see how each input lines up.")}
            </WizardStepBody>
          ) : null}

          {current === "calculate" ? (
            <WizardStepBody full lede="Build the expression from the inputs you pinned, or start from a template.">
              <div className="flex flex-wrap items-center gap-1">
                {draft.inputs.map((input) => (
                  <Button key={input.slot} variant="outline" size="xs" type="button" onClick={() => setState(appendFormulaToken(state, { kind: "input", slot: input.slot }))}>
                    Insert {input.alias}
                  </Button>
                ))}
                <Button variant="outline" size="xs" type="button" aria-label="Add" onClick={() => setState(appendFormulaToken(state, { kind: "operator", op: "+" }))}>+</Button>
                <Button variant="outline" size="xs" type="button" aria-label="Subtract" onClick={() => setState(appendFormulaToken(state, { kind: "operator", op: "-" }))}>-</Button>
                <Button variant="outline" size="xs" type="button" aria-label="Multiply" onClick={() => setState(appendFormulaToken(state, { kind: "operator", op: "*" }))}>×</Button>
                <Button variant="outline" size="xs" type="button" aria-label="Divide" onClick={() => setState(appendFormulaToken(state, { kind: "operator", op: "/" }))}>÷</Button>
                <Button variant="outline" size="xs" type="button" aria-label="Negate" onClick={() => setState(appendFormulaToken(state, { kind: "negate" }))}>−x</Button>
                <Button variant="outline" size="xs" type="button" aria-label="Open group" onClick={() => setState(appendFormulaToken(state, { kind: "open" }))}>(</Button>
                <Button variant="outline" size="xs" type="button" aria-label="Close group" onClick={() => setState(appendFormulaToken(state, { kind: "close" }))}>)</Button>
                <Input
                  aria-label="Constant"
                  className="h-7 w-24 text-xs"
                  inputMode="decimal"
                  value={constantText}
                  onChange={(event) => setConstantText(event.target.value)}
                />
                <Button
                  variant="outline"
                  size="xs"
                  type="button"
                  disabled={!Number.isFinite(Number(constantText)) || constantText.trim() === ""}
                  onClick={() => { setState(appendFormulaToken(state, { kind: "constant", value: Number(constantText) })); setConstantText(""); }}
                >
                  Insert constant
                </Button>
                <Button variant="outline" size="xs" type="button" onClick={() => setState(removeLastFormulaToken(state))}>Undo last term</Button>
                <Button variant="outline" size="xs" type="button" onClick={() => setState(clearFormula(state))}>Clear formula</Button>
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <Field className="gap-1">
                  <FieldLabel htmlFor="derived-template" className="text-xs">Template</FieldLabel>
                  <Select
                    /* The closed trigger renders the item's `label`, so it has
                       to be the same text the menu row shows. */
                    items={DERIVED_TEMPLATES.map(({ id, label, summary }) => ({ value: id, label: `${label} — ${summary}` }))}
                    value={template}
                    onValueChange={(value) => { if (typeof value === "string") { setTemplate(value as DerivedTemplateId); setTemplateSlots({}); } }}
                  >
                    <SelectTrigger id="derived-template" size="sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {DERIVED_TEMPLATES.map(({ id, label, summary }) => <SelectItem key={id} value={id}>{label} — {summary}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </Field>
                {DERIVED_TEMPLATES.find(({ id }) => id === template)!.roles.map((role) => (
                  <Field key={role.id} className="gap-1">
                    <FieldLabel htmlFor={`template-${role.id}`} className="text-xs">{role.label}</FieldLabel>
                    <Select
                      items={draft.inputs.map((input) => ({ value: String(input.slot), label: input.alias }))}
                      value={templateSlots[role.id] ?? ""}
                      onValueChange={(value) => { if (typeof value === "string") setTemplateSlots({ ...templateSlots, [role.id]: value }); }}
                    >
                      <SelectTrigger id={`template-${role.id}`} size="sm"><SelectValue placeholder="Choose an input" /></SelectTrigger>
                      <SelectContent>
                        {draft.inputs.map((input) => <SelectItem key={input.slot} value={String(input.slot)}>{input.alias}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </Field>
                ))}
                <Button
                  size="sm"
                  variant="outline"
                  type="button"
                  onClick={() => setState(applyTemplate(
                    state,
                    template,
                    Object.fromEntries(Object.entries(templateSlots).map(([role, slot]) => [role, Number(slot)])),
                  ))}
                >
                  Apply {DERIVED_TEMPLATES.find(({ id }) => id === template)!.label}
                </Button>
              </div>

              <Field className="gap-1">
                <FieldTitle className="text-xs">Expression</FieldTitle>
                <output className="font-mono text-sm">{formula || "—"}</output>
                {state.formulaError ? <Alert variant="danger"><AlertDescription>{state.formulaError}</AlertDescription></Alert> : null}
              </Field>

              {previewPanel("Run preview to see this expression against real rows.")}
            </WizardStepBody>
          ) : null}

          {current === "review" ? (
            <WizardStepBody full lede="Everything this version will retain, exactly as it will be published.">
              {willMint ? (
                <Alert variant="warn">
                  <AlertDescription>
                    <strong>Publishing mints a new version.</strong> A version-bearing field changed; history stays on v{definition!.currentVersion.version}.
                  </AlertDescription>
                </Alert>
              ) : null}
              {definition?.status === "needs_review" ? (
                <Alert variant="warn">
                  <AlertDescription className="flex items-center gap-2">
                    <span>A pinned source moved on. {definition.dependencyIssues.map(({ alias, issue }) => `${alias}: ${issue}`).join(", ")}</span>
                    <Button variant="outline" size="xs" type="button" disabled={reviewMutation.isPending} onClick={() => void reviewSourceUpdate()}>
                      Review source update
                    </Button>
                  </AlertDescription>
                </Alert>
              ) : null}

              <div className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3">
                <Field className="gap-1">
                  <FieldLabel htmlFor="derived-name" className="text-xs">Name</FieldLabel>
                  <Input id="derived-name" className="h-7 text-xs" value={draft.name} onChange={(event) => setState(setName(state, event.target.value))} />
                </Field>
                <Field className="gap-1">
                  <FieldLabel htmlFor="derived-description" className="text-xs">Description</FieldLabel>
                  <Input id="derived-description" className="h-7 text-xs" value={draft.description ?? ""} onChange={(event) => setState(setDescription(state, event.target.value))} />
                </Field>
                <Field className="gap-1">
                  <FieldLabel htmlFor="derived-unit" className="text-xs">Output unit</FieldLabel>
                  <Input id="derived-unit" className="h-7 text-xs" value={draft.outputUnit ?? ""} onChange={(event) => setState(setOutputUnit(state, event.target.value))} />
                  <FieldDescription className="text-xs">A display hint only; nothing is converted.</FieldDescription>
                </Field>
              </div>

              <KeyValueList>
                <dt>Formula</dt><dd className="font-mono">{formula || "—"}</dd>
                <dt>Minimum granularity</dt><dd>{minimumBucket ? `${minimumBucket} seconds` : "unknown"}</dd>
                <dt>Output unit</dt><dd>{draft.outputUnit ?? "none"}</dd>
              </KeyValueList>

              <Table aria-label="Pinned source versions" className="text-xs">
                <TableHeader>
                  <TableRow>
                    <TableHead>Input</TableHead>
                    <TableHead>Pinned version</TableHead>
                    <TableHead>Aggregate</TableHead>
                    <TableHead>Missing value</TableHead>
                    <TableHead>Alignment</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {draft.inputs.map((input) => {
                    const source = sourceFor(input.slot);
                    return (
                      <TableRow key={input.slot}>
                        <TableCell>{input.alias}{input.slot === draft.driverSlot ? " (driver)" : ""}</TableCell>
                        <TableCell>{source ? `${source.definitionName} v${source.version}` : "unknown"}</TableCell>
                        <TableCell>
                          {AGGREGATION_LABELS[input.aggregation]}
                          {input.percentileLevel === null ? "" : ` ${input.percentileLevel}`}
                        </TableCell>
                        <TableCell>{input.missingPolicy === "zero" ? "treated as zero" : "row omitted"}</TableCell>
                        <TableCell>
                          {draft.outputDimensions.map((dimension) => {
                            const alignment = alignmentOf(draft, input.slot, dimension.id);
                            return (
                              <Fragment key={dimension.id}>
                                {dimension.name}:{" "}
                                {alignment.kind === "match" ? `matched on ${alignment.sourceLabelName}` : alignment.kind === "broadcast" ? "broadcast" : "unanswered"}{" "}
                              </Fragment>
                            );
                          })}
                          {draft.outputDimensions.length ? null : "no dimensions"}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>

              {previewPanel(
                "Run preview to record coverage for this range.",
                preview ? (
                  <span role="status" className="text-xs">
                    {preview.coverage.outputRows} of {preview.coverage.driverRows} driver rows produced a value
                    {preview.columns.map((column) => {
                      const counts = preview.coverage.byInput[String(column.slot)];
                      return counts ? ` · ${column.alias} ${counts.presentRows}/${counts.totalDriverRows}` : "";
                    }).join("")}
                  </span>
                ) : null,
              )}
            </WizardStepBody>
          ) : null}
        </Wizard>
      </Surface>
    </View>
  );
}
