"use client";

import type { DerivedCalculation } from "@/lib/db/metadata-types";
import { scalarCalculation } from "@/lib/derived/calculations";
import { useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { AnalysisOperation, AnalysisResponse } from "@/lib/query/analysis-contract";
import { analysisGroupLabels, buildConsoleAnalysis } from "@/lib/ui/equation-analysis";
import type { DerivedMetricDraft } from "@/lib/derived/draft";
import type { DerivedPreviewQueryState, SourceCatalog } from "@/lib/ui/derived-authoring-model";
import { ApiRequestError } from "./api";
import { EquationResultChart } from "./equation-result-chart";
import { useEquationPreview } from "./use-equation-preview";

function Choice({ label, value, items, onChange }: { label: string; value: string; items: { value: string; label: string }[]; onChange: (value: string) => void }) {
  const id = useId();
  return <Field className="min-w-36 flex-1 gap-1"><FieldLabel htmlFor={id} className="text-xs">{label}</FieldLabel><Select items={items} value={value} onValueChange={(value) => { if (value !== null) onChange(value); }}>
    <SelectTrigger id={id} size="sm" aria-label={label}><SelectValue placeholder="Choose an input" /></SelectTrigger>
    <SelectContent>{items.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
  </Select></Field>;
}

const defaults: Record<AnalysisOperation["kind"], AnalysisOperation> = {
  trend: { kind: "trend", output: "slope" }, correlation: { kind: "correlation" },
  slo: { kind: "slo", output: "compliance", objective: 0.99 }, set: { kind: "set", output: "intersection" },
};
const hints = {
  trend: "Fit at least three observed buckets. Slope is change per second; threshold time is seconds from the last observed bucket.",
  correlation: "Pearson correlation over at least three paired buckets. Missing or constant series produce no value.",
  slo: "A = good observations; B = total observations. Choose count or summed counters. Whole-range results merge counts before division.",
  set: "Both string metrics must use the same identifiers, such as player IDs in both. Results are approximate; difference means A minus B. Intersection / B is the fraction of B also present in A.",
};

export function EquationAnalysisPanel({ draft, catalog, query, active, onPromote }: { draft: DerivedMetricDraft; catalog: SourceCatalog; query: DerivedPreviewQueryState; active: boolean; onPromote?: (calculation: Omit<DerivedCalculation, "slot" | "alias">, asOutput: boolean, context: { timeMode: "series" | "range"; groupBy: string[] }) => void }) {
  const [operation, setOperation] = useState<AnalysisOperation>(defaults.trend);
  const [a, setA] = useState<number | null>(null);
  const [b, setB] = useState<number | null>(null);
  const [groupBy, setGroupBy] = useState<string[]>([]);
  const [timeMode, setTimeMode] = useState<"series" | "range">("series");
  const [auto, setAuto] = useState(false);
  const [page, setPage] = useState(0);
  const slots = operation.kind === "trend" ? [a ?? -1] : [a ?? -1, b ?? -1];
  const labels = [...new Set([...analysisGroupLabels(draft, catalog, slots), ...groupBy])];
  let request = null;
  let blocker: string | null = null;
  try { request = buildConsoleAnalysis(draft, catalog, query, operation, slots, groupBy, timeMode); }
  catch (cause) { blocker = cause instanceof Error ? cause.message : "Complete the analysis settings."; }
  const preview = useEquationPreview<AnalysisResponse>("/api/query/v1/analysis", request, auto, active);
  const result = preview.result;
  const unit = result?.unit === "percentunit" ? "fraction (0–1)" : result?.unit === "s" ? "seconds" : result?.unit;
  const errorMessage = preview.error instanceof ApiRequestError && preview.error.fields ? Object.values(preview.error.fields).flat().join(" ") : preview.error?.message;
  const rows = result?.series.flatMap((series) => series.points.map((point) => ({ ...point, labels: series.labels }))) ?? [];
  const currentPage = Math.min(page, Math.max(0, Math.ceil(rows.length / 25) - 1));
  const outputs = operation.kind === "trend" ? ["slope", "line", "time_to_threshold"] : operation.kind === "slo" ? ["compliance", "burn_rate", "budget_remaining"] : operation.kind === "set" ? ["union", "intersection", "difference", "jaccard", "intersection_ratio"] : [];
  const options = draft.inputs.map((input) => ({ value: String(input.slot), label: `${input.alias} · ${input.aggregation}` }));
  return <section aria-label="Deep analysis" className="grid gap-3" onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); if (!blocker) preview.run(); } }}>
    <p className="text-muted-foreground text-xs">Uses input filters and offsets. Missing counterparts are omitted. Use an analysis as an equation input or output to save its calculation.</p>
    <div className="flex flex-wrap gap-2">
      <Choice label="Analysis" value={operation.kind} items={[{ value: "trend", label: "Trend" }, { value: "correlation", label: "Correlation" }, { value: "slo", label: "SLO" }, { value: "set", label: "Set comparison" }]} onChange={(kind) => { setOperation(defaults[kind as AnalysisOperation["kind"]]); if (kind === "trend" || kind === "correlation") setTimeMode("series"); }} />
      {outputs.length ? <Choice label="Analysis output" value={operation.kind === "correlation" ? "" : operation.output} items={outputs.map((value) => ({ value, label: value === "intersection_ratio" ? "Intersection / B" : value.replaceAll("_", " ") }))} onChange={(value) => {
        if (operation.kind === "trend") setOperation({ kind: "trend", output: value as "slope" | "line" | "time_to_threshold", ...(value === "time_to_threshold" ? { threshold: 100 } : {}) });
        if (operation.kind === "slo") setOperation({ ...operation, output: value as "compliance" | "burn_rate" | "budget_remaining" });
        if (operation.kind === "set") setOperation({ ...operation, output: value as "union" | "intersection" | "difference" | "jaccard" | "intersection_ratio" });
      }} /> : null}
    </div>
    <div className="flex flex-wrap gap-2">
      <Choice label={operation.kind === "slo" ? "A · Good observations" : "Analysis input A"} value={a === null ? "" : String(a)} items={options} onChange={(value) => setA(Number(value))} />
      {operation.kind !== "trend" ? <Choice label={operation.kind === "slo" ? "B · Total observations" : "Analysis input B"} value={b === null ? "" : String(b)} items={options} onChange={(value) => setB(Number(value))} /> : null}
    </div>
    <p className="text-muted-foreground text-xs">{hints[operation.kind]}</p>
    {operation.kind === "trend" && operation.output === "time_to_threshold" ? <Field><FieldLabel htmlFor="analysis-threshold">Upper threshold</FieldLabel><Input id="analysis-threshold" type="number" value={operation.threshold ?? ""} onChange={(event) => setOperation({ ...operation, threshold: event.target.value === "" ? undefined : Number(event.target.value) })} /></Field> : null}
    {operation.kind === "slo" ? <Field><FieldLabel htmlFor="analysis-objective">Objective (0–1)</FieldLabel><Input id="analysis-objective" type="number" step="any" value={Number.isFinite(operation.objective) ? operation.objective : ""} onChange={(event) => setOperation({ ...operation, objective: event.target.value === "" ? NaN : Number(event.target.value) })} /></Field> : null}
    {operation.kind === "set" ? <Field><FieldLabel htmlFor="analysis-domain">Identity alias (optional)</FieldLabel><Input id="analysis-domain" aria-describedby="analysis-domain-help" placeholder="e.g. Players" maxLength={128} value={operation.identityDomain ?? ""} onChange={(event) => setOperation({ ...operation, identityDomain: event.target.value })} /><p id="analysis-domain-help" className="text-muted-foreground text-xs">A descriptive label for the IDs being compared. Does not change the calculation.</p></Field> : null}
    {operation.kind === "slo" || operation.kind === "set" ? <Choice label="Analysis time mode" value={timeMode} items={[{ value: "series", label: "Time series" }, { value: "range", label: "Whole range (single stat)" }]} onChange={(value) => setTimeMode(value as "series" | "range")} /> : null}
    {timeMode === "range" ? <p className="text-muted-foreground text-xs">Merges each input’s full window before calculating one stat per group. Use input offsets to compare different windows.</p> : null}
    <div className="flex flex-wrap items-center gap-2"><span className="text-xs">Split analysis by</span>{labels.map((label) => <span key={label} className="flex items-center gap-1"><Checkbox aria-label={`Split analysis by ${label}`} checked={groupBy.includes(label)} onCheckedChange={(checked) => setGroupBy(checked ? [...groupBy, label] : groupBy.filter((name) => name !== label))} /><span className="font-mono text-xs">{label}</span></span>)}{!groupBy.length ? <span className="text-muted-foreground text-xs">All labels combined</span> : null}</div>
    <div className="flex items-center gap-2"><Checkbox id="analysis-auto" checked={auto} onCheckedChange={(value) => setAuto(Boolean(value))} /><FieldLabel htmlFor="analysis-auto" className="text-xs">Auto analysis</FieldLabel><Button className="ml-auto" size="xs" variant="outline" disabled={Boolean(blocker) || preview.loading} onClick={preview.run}>{preview.loading ? "Analyzing…" : "Run analysis"}</Button></div>
    {onPromote ? <div className="flex flex-wrap gap-2"><Button type="button" size="xs" variant="outline" disabled={Boolean(blocker)} onClick={() => onPromote({ operation, inputSlots: slots, ...(scalarCalculation({ slot: 8, alias: "analysis", operation, inputSlots: slots }) ? { bucketSeconds: Number(query.bucketSeconds) } : {}) }, false, { timeMode, groupBy })}>Use as equation input</Button><Button type="button" size="xs" variant="outline" disabled={Boolean(blocker)} onClick={() => onPromote({ operation, inputSlots: slots, ...(scalarCalculation({ slot: 8, alias: "analysis", operation, inputSlots: slots }) ? { bucketSeconds: Number(query.bucketSeconds) } : {}) }, true, { timeMode, groupBy })}>Use as equation output</Button><p className="text-xs text-muted-foreground">Saved analyses use the equation’s dimensions. Review alignment and preview before publishing.</p></div> : null}
    {blocker ? <p role="status" className="text-muted-foreground text-xs">{blocker}</p> : null}
    {preview.error ? <Alert variant="danger"><AlertDescription>{errorMessage}</AlertDescription></Alert> : null}
    {result ? <>
      <div className="flex flex-wrap gap-2 text-xs"><strong>{result.operation.kind} {result.operation.kind === "correlation" ? "" : result.operation.output.replaceAll("_", " ")}</strong>{unit ? <span>Unit: {unit}</span> : null}{preview.stale ? <Badge variant="warn">Out of date</Badge> : null}</div>
      {result.notices.map((notice) => <p key={notice} className="text-muted-foreground text-xs">{notice}</p>)}
      {!rows.length ? <p role="status" className="text-xs">No analysis values for this selection. Check the range, filters, and required observations.</p> : <>
        {result.timeMode === "series" ? <EquationResultChart series={result.series} bucketSeconds={result.bucketSeconds} label="Analysis chart" /> : null}
        <Table aria-label="Analysis results"><TableHeader><TableRow><TableHead>Time</TableHead><TableHead>Group</TableHead><TableHead>Value{unit ? ` (${unit})` : ""}</TableHead></TableRow></TableHeader><TableBody>{rows.slice(currentPage * 25, (currentPage + 1) * 25).map((row, index) => <TableRow key={index}><TableCell>{row.bucket}</TableCell><TableCell>{Object.entries(row.labels).map(([key, value]) => `${key}=${value}`).join(", ") || "All groups"}</TableCell><TableCell className="font-mono">{row.value}</TableCell></TableRow>)}</TableBody></Table>
        {rows.length > 25 ? <div className="flex items-center gap-2 text-xs"><Button size="xs" variant="outline" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous analysis page</Button><span>Page {currentPage + 1} of {Math.ceil(rows.length / 25)}</span><Button size="xs" variant="outline" disabled={(currentPage + 1) * 25 >= rows.length} onClick={() => setPage(currentPage + 1)}>Next analysis page</Button></div> : null}
      </>}
    </> : null}
  </section>;
}
