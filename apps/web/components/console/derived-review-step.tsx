"use client";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatOffset } from "@/lib/query/offset";
import { validateDerivedDraftShape } from "@/lib/derived/draft";
import {
  alignmentOf,
  mintsNewVersion,
  readableFormula,
  setDescription,
  setName,
  setOutputUnit,
  type DerivedAuthoringState,
  type DerivedStepId,
  type SourceCatalog,
} from "@/lib/ui/derived-authoring-model";

import { AGGREGATION_LABELS } from "./derived-input-dialog";
import type { DerivedView, PreviewStatus } from "./derived-types";

/**
 * Review: everything this version will retain, sectioned by the question it
 * answers, with an Edit action that goes to the step that owns it.
 *
 * A blank name blocks publishing and nothing else. It is not part of "is this
 * calculation right", which is what the preview asks, so it must never be the
 * reason a preview refuses to run.
 */

function Section({
  title,
  step,
  onEditStep,
  children,
}: {
  title: string;
  /** Which step owns this content. `null` means Review itself edits it here,
   * so there is nowhere to send the operator and no action is offered. */
  step: DerivedStepId | null;
  onEditStep: (step: DerivedStepId, focusTarget?: string) => void;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="grid gap-1.5 rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <FieldTitle className="text-xs">{title}</FieldTitle>
        <span className="ml-auto" />
        {step ? (
          <Button variant="ghost" size="xs" type="button" onClick={() => onEditStep(step)}>Edit {title.toLowerCase()}</Button>
        ) : null}
      </div>
      {children}
    </section>
  );
}

export function DerivedReviewStep({
  state,
  definition,
  catalog,
  minimumBucketSeconds,
  previewStatus,
  currentFingerprint,
  publishDiagnostics,
  onChange,
  onEditStep,
  onReviewSourceUpdate,
}: {
  state: DerivedAuthoringState;
  definition: DerivedView | null;
  catalog: SourceCatalog;
  minimumBucketSeconds: number;
  previewStatus: PreviewStatus;
  currentFingerprint: string;
  publishDiagnostics: Record<DerivedStepId, readonly string[]>;
  onChange: (state: DerivedAuthoringState) => void;
  onEditStep: (step: DerivedStepId, focusTarget?: string) => void;
  onReviewSourceUpdate: () => void;
}) {
  const { draft } = state;
  const nameDiagnostic = validateDerivedDraftShape(draft, "publish").name?.[0];
  const willMint = definition ? mintsNewVersion(definition.currentVersion, draft) : false;
  const formula = readableFormula(draft);
  const previewed = previewStatus.kind === "success" && previewStatus.fingerprint === currentFingerprint ? previewStatus.result : null;
  const blocking = (["inputs", "align", "calculate", "review"] as const)
    .flatMap((step) => publishDiagnostics[step].map((message) => ({ step, message })));

  return (
    <div className="grid content-start gap-3">
      {willMint ? (
        <Alert variant="warn">
          <AlertDescription>
            <strong>Publishing mints a new version.</strong> A version-bearing field changed; history stays on
            v{definition!.currentVersion.version}.
          </AlertDescription>
        </Alert>
      ) : null}

      {definition?.status === "needs_review" ? (
        <Alert variant="warn">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>
              A source version moved on. {definition.dependencyIssues.map(({ alias, issue }) => `${alias}: ${issue}`).join(", ")}
            </span>
            <Button variant="outline" size="xs" type="button" onClick={onReviewSourceUpdate}>
              Review source update
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <Section title="Name and unit" step={null} onEditStep={onEditStep}>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
          <Field data-invalid={Boolean(nameDiagnostic) || undefined} className="gap-1">
            <FieldLabel htmlFor="derived-name" className="text-xs">Name</FieldLabel>
            <Input
              id="derived-name"
              className="h-7 font-mono text-xs"
              value={draft.name}
              onChange={(event) => onChange(setName(state, event.target.value))}
              aria-invalid={Boolean(nameDiagnostic)}
              autoCapitalize="none"
              spellCheck={false}
            />
            <FieldError>{nameDiagnostic}</FieldError>
            <FieldDescription className="text-xs">Lowercase letters, digits, and single underscores; for example, checkout_request_duration.</FieldDescription>
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor="derived-description" className="text-xs">Description</FieldLabel>
            <Input
              id="derived-description"
              className="h-7 text-xs"
              value={draft.description ?? ""}
              onChange={(event) => onChange(setDescription(state, event.target.value))}
            />
          </Field>
          <Field className="gap-1">
            <FieldLabel htmlFor="derived-unit" className="text-xs">Output unit</FieldLabel>
            <Input
              id="derived-unit"
              className="h-7 text-xs"
              value={draft.outputUnit ?? ""}
              onChange={(event) => onChange(setOutputUnit(state, event.target.value))}
            />
            <FieldDescription className="text-xs">A display hint only; nothing is converted.</FieldDescription>
          </Field>
        </div>
      </Section>

      <Section title="Calculation" step="calculate" onEditStep={onEditStep}>
        <p className="text-xs">
          For every {minimumBucketSeconds ? `${minimumBucketSeconds}-second` : ""} bucket and each combination of{" "}
          {draft.outputDimensions.length
            ? draft.outputDimensions.map(({ name }) => name).join(", ")
            : "no dimensions (one series per bucket)"}
          , this metric computes:
        </p>
        <output className="font-mono text-sm">{formula || "—"}</output>
        <span className="text-muted-foreground text-xs">
          Minimum granularity {minimumBucketSeconds ? `${minimumBucketSeconds} seconds` : "unknown"}
          {draft.outputUnit ? ` · reported in ${draft.outputUnit}` : ""}
        </span>
      </Section>

      {draft.calculations?.length ? <Section title="Saved analysis calculations" step="calculate" onEditStep={onEditStep}>
        {draft.calculations.map(c => <p key={c.slot} className="text-xs"><strong>{c.alias}</strong>: {c.operation.kind} {c.operation.kind === "correlation" ? "" : c.operation.output.replaceAll("_", " ")}
          {" · "}{c.inputSlots.map(slot => draft.inputs.find(i => i.slot === slot)?.alias ?? "missing input").join(", ")}
          {c.bucketSeconds ? ` · samples every ${c.bucketSeconds}s · whole-range output` : " · uses query window"}
          {c.operation.kind === "slo" ? ` · objective ${c.operation.objective}` : ""}
          {c.operation.kind === "trend" && c.operation.threshold !== undefined ? ` · threshold ${c.operation.threshold}` : ""}
          {c.operation.kind === "set" ? " · approximate; shared entity identifiers required" : ""}
        </p>)}
      </Section> : null}

      <Section title="Inputs and alignment" step="inputs" onEditStep={onEditStep}>
        <div className="max-w-full overflow-auto">
          <Table aria-label="Source versions" className="text-xs">
            <TableHeader>
              <TableRow>
                <TableHead>Input</TableHead>
                <TableHead>Pinned version</TableHead>
                <TableHead>Aggregate</TableHead>
                <TableHead>Time offset</TableHead>
                <TableHead>Filters</TableHead>
                <TableHead>Missing value</TableHead>
                <TableHead>Alignment</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {draft.inputs.map((input) => {
                const source = catalog.find((candidate) => candidate.sourceMetricVersionId === input.sourceMetricVersionId);
                return (
                  <TableRow key={input.slot}>
                    <TableCell>{input.alias}{input.slot === draft.driverSlot ? " (Base metric)" : ""}</TableCell>
                    <TableCell>{source ? `${source.definitionName} v${source.version}` : "unknown"}</TableCell>
                    <TableCell>
                      {AGGREGATION_LABELS[input.aggregation]}
                      {input.percentileLevel === null ? "" : ` ${input.percentileLevel}`}
                    </TableCell>
                    <TableCell>{input.offsetSeconds ? `${formatOffset(input.offsetSeconds)} ago` : "none"}</TableCell>
                    <TableCell>
                      {input.filters.length
                        ? input.filters.map((filter) => `${filter.label} ${filter.op} ${filter.values.join("/")}`).join("; ")
                        : "none"}
                    </TableCell>
                    <TableCell>
                      {input.slot === draft.driverSlot
                        ? "decides buckets and label combinations"
                        : input.missingPolicy === "zero" ? "treated as zero" : "row omitted"}
                    </TableCell>
                    <TableCell>
                      {draft.outputDimensions.length
                        ? draft.outputDimensions.map((dimension) => {
                          const alignment = alignmentOf(draft, input.slot, dimension.id);
                          return `${dimension.name}: ${alignment.kind === "match" ? `matched on ${alignment.sourceLabelName}` : alignment.kind === "broadcast" ? "broadcast" : "unanswered"}`;
                        }).join("; ")
                        : "no dimensions"}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
        <Button variant="ghost" size="xs" type="button" className="justify-self-start" onClick={() => onEditStep("align")}>
          Edit alignment
        </Button>
      </Section>

      <Section title="Preview evidence" step={null} onEditStep={onEditStep}>
        {previewed ? (
          <span role="status" className="text-xs">
            {previewed.stage === "calculation"
              ? `${previewed.coverage.outputRows} of ${previewed.coverage.driverRows} base-metric rows produced a value`
              : `${previewed.coverage.driverRows} base-metric rows aligned`}
            {previewed.columns.map((column) => {
              const counts = previewed.coverage.byInput[String(column.slot)];
              return counts ? ` · ${column.alias} ${counts.presentRows}/${counts.totalDriverRows}` : "";
            }).join("")}
          </span>
        ) : (
          <span className="text-muted-foreground text-xs">
            No preview has been run for the current draft. A preview is evidence, not a publishing requirement.
          </span>
        )}
      </Section>

      {blocking.length ? (
        <Alert variant="danger" role="alert">
          <AlertDescription>
            <span>Publishing is blocked:</span>
            <ul className="mt-1 grid gap-1">
              {blocking.map((entry, index) => (
                <li key={index} className="flex flex-wrap items-center gap-1.5">
                  <span>{entry.message}</span>
                  <Button variant="ghost" size="xs" type="button" onClick={() => onEditStep(entry.step)}>
                    Fix in {entry.step}
                  </Button>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : (
        <Badge variant="ok">Ready to publish</Badge>
      )}
    </div>
  );
}
