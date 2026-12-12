"use client";

import { useState, type ReactNode } from "react";
import { ChartLine } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { DerivedMetricDraft } from "@/lib/derived/draft";
import { omissionText, type DerivedPreviewQueryState, type DerivedStepId } from "@/lib/ui/derived-authoring-model";

import { localDateTime } from "@/lib/ui/time";
import { EquationResultChart, type ResultSeries } from "./equation-result-chart";
import type { DerivedPreviewResponse, PreviewStatus } from "./derived-types";

/**
 * One preview panel, mounted beside Align, Calculate, and Review.
 *
 * Its whole job is to never lie about what is on screen. A draft edit does not
 * blank the last real table — losing it would make comparing before and after
 * impossible — but it does mark it `Out of date`, because a stale table
 * presented as current is worse than no table at all. The `fingerprint`
 * comparison is what makes that judgement rather than a guess.
 */

const DERIVED_PREVIEW_PAGE_SIZE = 25;

function PreviewTable({ result, draft, compact }: { result: DerivedPreviewResponse; draft: DerivedMetricDraft; compact: boolean }) {
  const [page, setPage] = useState(1);
  const dimensions = [...new Set(result.rows.flatMap((row) => Object.keys(row.labels)))];
  const totalPages = Math.ceil(result.rows.length / DERIVED_PREVIEW_PAGE_SIZE);
  const activePage = Math.min(page, Math.max(totalPages, 1));
  const shownRows = result.rows.map((row, rowIndex) => ({ row, rowIndex })).slice((activePage - 1) * DERIVED_PREVIEW_PAGE_SIZE, activePage * DERIVED_PREVIEW_PAGE_SIZE);
  if (!result.rows.length) {
    return (
      <Alert variant="warn">
        <AlertDescription>
          The selected range produced no base-metric rows. Either the range holds no data for the base metric, or
          its filters exclude everything.
        </AlertDescription>
      </Alert>
    );
  }
  // Narrow once, index by position: the two stages are one discriminated union
  // and the calculated columns only exist on one arm of it.
  const calculated = result.stage === "calculation" ? result.rows : null;
  const allOmitted = calculated?.every((row) => row.value === null) ?? false;
  return (
    <>
      {allOmitted ? (
        <Alert variant="warn">
          <AlertDescription>Every row was omitted. The reasons are in the last column.</AlertDescription>
        </Alert>
      ) : null}
      <div className="max-h-80 max-w-full overflow-auto">
        <Table aria-label={result.stage === "alignment" ? "Aligned inputs" : "Equation preview"} className="text-xs">
          <TableHeader className="sticky top-0 bg-surface-raised">
            <TableRow>
              <TableHead>Bucket</TableHead>
              {dimensions.map((name) => <TableHead key={name}>{name}</TableHead>)}
              {result.columns.map((column) => {
                // An empty alignment map means "no dimensions to align", which
                // every input has when the metric declares none. Only the
                // driver slot identifies the driver.
                if (compact) return <TableHead key={column.slot}>{column.alias}</TableHead>;
                const entries = Object.entries(column.alignmentByDimension);
                return (
                  <TableHead key={column.slot}>
                    {column.alias}
                    <span className="text-muted-foreground ml-1">
                      {column.slot === draft.driverSlot
                        ? "(Base metric)"
                        : entries.length
                          ? `(${entries.map(([name, alignment]) => `${name}: ${alignment}`).join(", ")})`
                          : "(no dimensions)"}
                    </span>
                  </TableHead>
                );
              })}
              {result.stage === "calculation" ? <TableHead>Value{compact && draft.outputUnit ? ` (${draft.outputUnit})` : ""}</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shownRows.map(({ row, rowIndex }) => (
              <TableRow key={`${row.bucket}-${rowIndex}`}>
                <TableCell>{row.bucket}</TableCell>
                {dimensions.map((name) => (
                  <TableCell key={name}>{row.labels[name] ?? "—"}</TableCell>
                ))}
                {result.columns.map((column) => {
                  const value = row.inputs.find((input) => input.slot === column.slot)?.value ?? null;
                  return <TableCell key={column.slot}>{value === null ? "missing" : value}</TableCell>;
                })}
                {calculated ? (
                  <TableCell title={calculated[rowIndex]!.value?.toString()} className={compact ? "font-medium text-primary" : undefined}>
                    {calculated[rowIndex]!.value === null
                      ? omissionText(calculated[rowIndex]!.omissionReason) ?? "omitted"
                      : compact ? Number(calculated[rowIndex]!.value!.toPrecision(6)) : calculated[rowIndex]!.value}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {totalPages > 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs">
          <span>Showing {(activePage - 1) * DERIVED_PREVIEW_PAGE_SIZE + 1}–{Math.min(activePage * DERIVED_PREVIEW_PAGE_SIZE, result.rows.length)} of {result.rows.length} preview rows.</span>
          <span className="flex items-center gap-2">
            <Button size="xs" type="button" variant="outline" disabled={activePage === 1} onClick={() => setPage(activePage - 1)}>Previous page</Button>
            <span>Page {activePage} of {totalPages}</span>
            <Button size="xs" type="button" variant="outline" disabled={activePage === totalPages} onClick={() => setPage(activePage + 1)}>Next page</Button>
          </span>
        </div>
      ) : null}
    </>
  );
}

function Coverage({ result }: { result: DerivedPreviewResponse }) {
  const perInput = result.columns
    .map((column) => {
      const counts = result.coverage.byInput[String(column.slot)];
      return counts ? `${column.alias} ${counts.presentRows}/${counts.totalDriverRows}` : null;
    })
    .filter((entry): entry is string => entry !== null);
  return (
    <span role="status" className="text-muted-foreground text-xs">
      {result.stage === "calculation"
        ? `${result.coverage.outputRows} of ${result.coverage.driverRows} base-metric rows produced a value`
        : `${result.coverage.driverRows} base-metric rows`}
      {perInput.length ? ` · ${perInput.join(" · ")}` : ""}
    </span>
  );
}

export function DerivedPreviewPanel({
  step,
  stage,
  draft,
  formulaText,
  query,
  status,
  currentFingerprint,
  onQueryChange,
  onRun,
  onEditStep,
  resultDraft,
  resultBucketSeconds,
  resultTimeMode,
  autoPreview = false,
  onAutoPreviewChange,
  controlsOnly = false,
  compact = false,
  children,
}: {
  resultDraft?: DerivedMetricDraft;
  resultBucketSeconds?: number;
  resultTimeMode?: "series" | "range";
  autoPreview?: boolean;
  onAutoPreviewChange?: (enabled: boolean) => void;
  controlsOnly?: boolean;
  compact?: boolean;
  children?: ReactNode;
  step: DerivedStepId;
  stage: "alignment" | "calculation";
  draft: DerivedMetricDraft;
  /** Part of the fingerprint the wizard computes; kept in the props so the
   * panel and the wizard cannot disagree about what "current" means. */
  formulaText: string;
  query: DerivedPreviewQueryState;
  status: PreviewStatus;
  currentFingerprint: string;
  onQueryChange: (query: DerivedPreviewQueryState) => void;
  onRun: () => void;
  onEditStep: (step: DerivedStepId, focusTarget?: string) => void;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showChart, setShowChart] = useState(true);
  const previous = status.kind === "loading" || status.kind === "error"
    ? status.previous
    : status.kind === "blocked"
      ? status.previous ?? null
      : null;
  const shown = status.kind === "success" ? status.result : previous;
  const stale = status.kind === "success" ? status.fingerprint !== currentFingerprint : shown !== null;
  const loading = status.kind === "loading";
  const series: ResultSeries[] = [];
  if (shown?.stage === "calculation") {
    const grouped = new Map<string, ResultSeries>();
    for (const row of shown.rows) {
      const key = JSON.stringify(Object.entries(row.labels).sort(([a], [b]) => a.localeCompare(b)));
      const item = grouped.get(key) ?? { labels: row.labels, points: [] };
      item.points.push({ bucket: row.bucket, value: row.value }); grouped.set(key, item);
    }
    series.push(...grouped.values());
  }

  return (
    <div className="grid content-start gap-2" aria-busy={loading || undefined}>
      {!controlsOnly ? <div className="flex flex-wrap items-center gap-2">
        <FieldTitle className="text-xs">
          {stage === "alignment" ? "Aligned inputs" : "Calculated preview"}
        </FieldTitle>
        {stale && shown ? <Badge variant="warn">Out of date</Badge> : null}
        <span className="ml-auto" />
        {onAutoPreviewChange ? <span className="flex items-center gap-1"><Checkbox id="auto-equation-preview" checked={autoPreview} onCheckedChange={(value) => onAutoPreviewChange(Boolean(value))} /><FieldLabel htmlFor="auto-equation-preview" className="text-xs">Auto preview</FieldLabel></span> : null}
        <Button
          variant="outline"
          size="xs"
          type="button"
          disabled={loading || status.kind === "blocked"}
          onClick={onRun}
        >
          {loading ? "Previewing…" : "Run preview"}
        </Button>
      </div> : null}

      {compact && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="mr-auto">{query.fromLocal.replace("T", " ")} – {query.toLocal.replace("T", " ")} · {query.timeMode === "range" ? "Whole range" : `${query.bucketSeconds}s`}</span>
        <Button size="xs" variant="outline" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(!settingsOpen)}>Preview settings</Button>
      </div>}
      <div className={compact ? (settingsOpen ? "grid gap-2" : "hidden") : "contents"}>
      <div className="flex flex-wrap items-center gap-1" aria-label="Preview time shortcuts">
        {[1, 6, 24].map((hours) => <Button key={hours} variant="ghost" size="xs" type="button" onClick={() => {
          const now = new Date();
          onQueryChange({ ...query, fromLocal: localDateTime(new Date(now.getTime() - hours * 3600000)), toLocal: localDateTime(now) });
        }}>Last {hours}h</Button>)}
      </div>
      {!controlsOnly ? <ToggleGroup value={[query.timeMode ?? "series"]} onValueChange={(values) => { if (values[0]) onQueryChange({ ...query, timeMode: values[0] as "series" | "range" }); }} aria-label="Preview time mode">
        <ToggleGroupItem value="series">Time series</ToggleGroupItem><ToggleGroupItem value="range">Whole range</ToggleGroupItem>
      </ToggleGroup> : null}
      {!controlsOnly && query.timeMode === "range" ? <p className="text-muted-foreground text-xs">Merge each input over the selected range before calculating the formula.</p> : null}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Field className="gap-1">
          <FieldLabel htmlFor={`preview-from-${step}`} className="text-xs">From (local time)</FieldLabel>
          <Input
            id={`preview-from-${step}`}
            type="datetime-local"
            className="h-7 text-xs"
            value={query.fromLocal}
            onChange={(event) => onQueryChange({ ...query, fromLocal: event.target.value })}
          />
        </Field>
        <Field className="gap-1">
          <FieldLabel htmlFor={`preview-to-${step}`} className="text-xs">To (local time)</FieldLabel>
          <Input
            id={`preview-to-${step}`}
            type="datetime-local"
            className="h-7 text-xs"
            value={query.toLocal}
            onChange={(event) => onQueryChange({ ...query, toLocal: event.target.value })}
          />
        </Field>
        {controlsOnly || query.timeMode !== "range" ? <Field className="gap-1">
          <FieldLabel htmlFor={`preview-bucket-${step}`} className="text-xs">Bucket (seconds)</FieldLabel>
          <Input
            id={`preview-bucket-${step}`}
            className="h-7 w-24 text-xs"
            inputMode="numeric"
            value={query.bucketSeconds}
            onChange={(event) => onQueryChange({ ...query, bucketSeconds: event.target.value })}
          />
        </Field> : null}
      </div>

      {!controlsOnly ? <>
      <div className="flex flex-wrap items-center gap-2">
        {draft.outputDimensions.map((dimension) => (
          <span key={dimension.id} className="flex items-center gap-1">
            <Checkbox
              id={`group-${step}-${dimension.id}`}
              aria-label={`Group preview by ${dimension.name}`}
              checked={query.groupBy.includes(dimension.name)}
              onCheckedChange={(checked) => onQueryChange({
                ...query,
                groupBy: checked
                  ? [...query.groupBy, dimension.name]
                  : query.groupBy.filter((name) => name !== dimension.name),
              })}
            />
            <FieldLabel htmlFor={`group-${step}-${dimension.id}`} className="text-xs">{dimension.name}</FieldLabel>
          </span>
        ))}
      </div>

      {query.filters.map((filter, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs">{filter.label}</span>
          <Input
            aria-label={`Preview filter ${index + 1} values`}
            className="h-7 w-52 text-xs"
            value={filter.values}
            onChange={(event) => onQueryChange({
              ...query,
              filters: query.filters.map((existing, position) =>
                (position === index ? { ...existing, values: event.target.value } : existing)),
            })}
          />
          <Button
            variant="outline"
            size="xs"
            type="button"
            onClick={() => onQueryChange({ ...query, filters: query.filters.filter((_, position) => position !== index) })}
          >
            Remove preview filter {index + 1}
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-1">
        {draft.outputDimensions
          .filter((dimension) => !query.filters.some((filter) => filter.label === dimension.name))
          .map((dimension) => (
            <Button
              key={dimension.id}
              variant="outline"
              size="xs"
              type="button"
              onClick={() => onQueryChange({ ...query, filters: [...query.filters, { label: dimension.name, op: "in", values: "" }] })}
            >
              Filter preview by {dimension.name}
            </Button>
          ))}
      </div>

      </> : null}
      </div>
      {!controlsOnly ? <>
      {status.kind === "blocked" && !shown && !draft.inputs.length && !formulaText.trim() ? (
        <div className="mt-3 grid justify-items-center gap-2 rounded-lg border border-dashed bg-surface-inset px-6 py-9 text-center">
          <ChartLine className="size-6 text-ring" aria-hidden />
          <h3 className="text-sm font-semibold">Preview your equation</h3>
          <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
            Add a metric and write a formula. Run a preview to see values from the selected time range before publishing.
          </p>
        </div>
      ) : status.kind === "blocked" ? (
        <Alert variant="warn">
          <AlertDescription>
            <span>Check these settings before previewing</span>
            <ul className="mt-1 grid gap-1">
              {status.reasons.map((reason, index) => (
                <li key={index} className="flex flex-wrap items-center gap-1.5">
                  <span>{reason.message}</span>
                  <Button variant="ghost" size="xs" type="button" onClick={() => onEditStep(reason.step, reason.field)}>
                    Fix in {reason.step}
                  </Button>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {status.kind === "error" ? (
        <Alert variant="danger" role="alert">
          <AlertDescription>
            {status.fields && Object.keys(status.fields).length ? (
              <ul className="grid gap-1">
                {Object.entries(status.fields).flatMap(([field, messages]) =>
                  messages.map((message, index) => (
                    <li key={`${field}-${index}`} className="flex flex-wrap items-center gap-1.5">
                      <span><span className="font-mono">{field}</span>: {message}</span>
                    </li>
                  )))}
              </ul>
            ) : (
              <span>{status.message}</span>
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      {loading && !previous ? (
        <div className="grid gap-1">
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-3/4" />
        </div>
      ) : null}

      {shown ? (
        <>
          {stale ? (
            <span role="status" className="text-muted-foreground text-xs">Showing previous preview</span>
          ) : null}
          <Coverage result={shown} />
          {shown.stage === "calculation" && resultTimeMode !== "range" && series.length ? <>
            <Button type="button" variant="ghost" size="xs" className="justify-self-start" aria-expanded={showChart} onClick={() => setShowChart(!showChart)}>{showChart ? "Hide chart" : "Show chart"}</Button>
            {showChart ? <EquationResultChart series={series} bucketSeconds={resultBucketSeconds} label="Equation preview chart" /> : null}
          </> : null}
          <PreviewTable result={shown} draft={resultDraft ?? draft} compact={compact} />
        </>
      ) : status.kind === "idle" ? (
        <Alert>
          <AlertDescription>
            {stage === "alignment"
              ? "Run preview to see how each input lines up. No formula is needed."
              : "Run preview to see this calculation against real rows."}
          </AlertDescription>
        </Alert>
      ) : null}
      </> : null}
      {children}
    </div>
  );
}
