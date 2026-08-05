"use client";

import { useState } from "react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel, FieldTitle } from "@/components/ui/field";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { DerivedMetricDraft } from "@/lib/derived/draft";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { omissionText, type DerivedPreviewQueryState, type DerivedStepId } from "@/lib/ui/derived-authoring-model";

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

function StageColumns({ draft }: { draft: DerivedMetricDraft }) {
  return (
    <>
      <TableHead>Bucket</TableHead>
      {draft.outputDimensions.map((dimension) => <TableHead key={dimension.id}>{dimension.name}</TableHead>)}
    </>
  );
}

const DERIVED_PREVIEW_PAGE_SIZE = 25;

function PreviewTable({ result, draft }: { result: DerivedPreviewResponse; draft: DerivedMetricDraft }) {
  const [page, setPage] = useState(1);
  const [display, setDisplay] = useState<"chart" | "table">("table");
  const calculable = result.stage === "calculation"
    && new Set(result.rows.map((row) => row.bucket)).size >= 2
    && result.rows.some((row) => row.value !== null);
  const activeDisplay = calculable ? display : "table";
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
  const chartRows = result.stage === "calculation" ? (() => {
    const dimensions = draft.outputDimensions.map((dimension) => dimension.name);
    const series = new Map<string, string>();
    for (const row of result.rows) {
      const key = dimensions.map((name) => `${name}=${row.labels[name] ?? ""}`).join("·");
      series.set(key, dimensions.length ? dimensions.map((name) => `${name}=${row.labels[name] ?? ""}`).join(" · ") : "All rows");
    }
    const points = new Map<string, Record<string, string | number | null>>();
    for (const row of result.rows) {
      const key = dimensions.map((name) => `${name}=${row.labels[name] ?? ""}`).join("·");
      const point = points.get(row.bucket) ?? { bucket: row.bucket };
      point[key] = row.value;
      points.set(row.bucket, point);
    }
    return { series: [...series], points: [...points.values()] };
  })() : null;
  return (
    <>
      {calculable ? (
        <ToggleGroup aria-label="Preview display" value={[activeDisplay]} onValueChange={([next]) => { if (next === "chart" || next === "table") setDisplay(next); }} size="sm" variant="outline">
          <ToggleGroupItem value="chart">Chart</ToggleGroupItem><ToggleGroupItem value="table">Table</ToggleGroupItem>
        </ToggleGroup>
      ) : null}
      {calculable && activeDisplay === "chart" && chartRows ? (
        <ChartContainer
          className="h-64 w-full rounded-lg border bg-muted/20 p-2"
          config={Object.fromEntries(chartRows.series.map(([key, label], index) => [key, { label, color: `var(--chart-${(index % 5) + 1})` }])) as ChartConfig}
          role="img"
          aria-label="Equation preview chart"
          aria-describedby="derived-preview-chart-description"
        >
          <LineChart accessibilityLayer data={chartRows.points}><CartesianGrid vertical={false} /><XAxis dataKey="bucket" /><YAxis /><ChartTooltip content={<ChartTooltipContent />} />
            {chartRows.series.map(([key]) => <Line key={key} dataKey={key} type="linear" stroke={`var(--color-${key})`} dot={false} isAnimationActive={false} connectNulls={false} />)}
          </LineChart>
        </ChartContainer>
      ) : null}
      {calculable && activeDisplay === "chart" ? <p id="derived-preview-chart-description" className="sr-only">Calculated values over time. Each result label set is a separate series; omitted points appear as gaps. The table contains exact values and omission reasons.</p> : null}
      <div hidden={calculable && activeDisplay === "chart"}>
      {allOmitted ? (
        <Alert variant="warn">
          <AlertDescription>Every row was omitted. The reasons are in the last column.</AlertDescription>
        </Alert>
      ) : null}
      <div className="max-h-80 max-w-full overflow-auto">
        <Table aria-label={result.stage === "alignment" ? "Aligned inputs" : "Equation preview"} className="text-xs">
          <TableHeader className="sticky top-0 bg-background">
            <TableRow>
              <StageColumns draft={draft} />
              {result.columns.map((column) => {
                // An empty alignment map means "no dimensions to align", which
                // every input has when the metric declares none. Only the
                // driver slot identifies the driver.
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
              {result.stage === "calculation" ? <TableHead>Value</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shownRows.map(({ row, rowIndex }) => (
              <TableRow key={`${row.bucket}-${rowIndex}`}>
                <TableCell>{row.bucket}</TableCell>
                {draft.outputDimensions.map((dimension) => (
                  <TableCell key={dimension.id}>{row.labels[dimension.name] ?? "—"}</TableCell>
                ))}
                {result.columns.map((column) => {
                  const value = row.inputs.find((input) => input.slot === column.slot)?.value ?? null;
                  return <TableCell key={column.slot}>{value === null ? "missing" : value}</TableCell>;
                })}
                {calculated ? (
                  <TableCell>
                    {calculated[rowIndex]!.value === null
                      ? omissionText(calculated[rowIndex]!.omissionReason) ?? "omitted"
                      : calculated[rowIndex]!.value}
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
      </div>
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
  query,
  status,
  currentFingerprint,
  onQueryChange,
  onRun,
  onEditStep,
}: {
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
  const previous = status.kind === "loading" || status.kind === "error" ? status.previous : null;
  const shown = status.kind === "success" ? status.result : previous;
  const stale = status.kind === "success" ? status.fingerprint !== currentFingerprint : shown !== null;
  const loading = status.kind === "loading";

  return (
    <div className="grid content-start gap-2" aria-busy={loading || undefined}>
      <div className="flex flex-wrap items-center gap-2">
        <FieldTitle className="text-xs">
          {stage === "alignment" ? "Aligned inputs" : "Calculated preview"}
        </FieldTitle>
        {stale && shown ? <Badge variant="warn">Out of date</Badge> : null}
        <span className="ml-auto" />
        <Button
          variant="outline"
          size="xs"
          type="button"
          disabled={loading || status.kind === "blocked"}
          onClick={onRun}
        >
          {loading ? "Previewing…" : "Run preview"}
        </Button>
      </div>

      <div className="flex flex-wrap items-end gap-2">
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
        <Field className="gap-1">
          <FieldLabel htmlFor={`preview-bucket-${step}`} className="text-xs">Bucket (seconds)</FieldLabel>
          <Input
            id={`preview-bucket-${step}`}
            className="h-7 w-24 text-xs"
            inputMode="numeric"
            value={query.bucketSeconds}
            onChange={(event) => onQueryChange({ ...query, bucketSeconds: event.target.value })}
          />
        </Field>
      </div>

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

      {status.kind === "blocked" ? (
        <Alert variant="warn">
          <AlertDescription>
            <span>This preview cannot run yet:</span>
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
          <PreviewTable result={shown} draft={draft} />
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
    </div>
  );
}
