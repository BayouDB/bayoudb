"use client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { scalarCalculation } from "@/lib/derived/calculations";
import type { DerivedCalculation } from "@/lib/db/metadata-types";
import { saveCalculation, removeCalculation, suggestAlias, type DerivedAuthoringState } from "@/lib/ui/derived-authoring-model";

const operations: { label: string; operation: DerivedCalculation["operation"] }[] = [
  ...(["intersection", "intersection_ratio", "union", "difference", "jaccard"] as const).map(output => ({ label: `Set: ${output.replaceAll("_", " ")}`, operation: { kind: "set" as const, output } })),
  ...(["compliance", "burn_rate", "budget_remaining"] as const).map(output => ({ label: `SLO: ${output.replaceAll("_", " ")}`, operation: { kind: "slo" as const, output, objective: 0.99 } })),
  ...(["slope", "line", "time_to_threshold"] as const).map(output => ({ label: `Trend: ${output.replaceAll("_", " ")}`, operation: { kind: "trend" as const, output, ...(output === "time_to_threshold" ? { threshold: 100 } : {}) } })),
  { label: "Correlation", operation: { kind: "correlation" } },
];
function Choice({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }) {
  return <Field className="gap-1"><FieldLabel className="text-xs">{label}</FieldLabel><Select items={options} value={value} onValueChange={v => { if (v !== null) onChange(v); }}><SelectTrigger size="sm" aria-label={label}><SelectValue /></SelectTrigger><SelectContent>{options.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent></Select></Field>;
}
export function EquationCalculationsEditor({ state, onChange }: { state: DerivedAuthoringState; onChange: (state: DerivedAuthoringState) => void }) {
  const calculations = state.draft.calculations ?? [];
  const save = (c: DerivedCalculation) => onChange(saveCalculation(state, c));
  return <section aria-label="Analysis inputs" className="grid gap-3">
    <div className="flex items-center justify-between"><strong className="text-sm">Analysis inputs</strong><Button type="button" size="xs" variant="outline" disabled={!state.draft.inputs.length || calculations.length >= 8} onClick={() => {
      const slot = Array.from({ length: 8 }, (_, i) => i + 8).find(s => !calculations.some(c => c.slot === s))!;
      save({ slot, alias: suggestAlias("analysis", [...state.draft.inputs, ...calculations].map(i => i.alias)), operation: { kind: "set", output: "intersection" }, inputSlots: [state.draft.inputs[0]!.slot, state.draft.inputs[1]?.slot ?? state.draft.inputs[0]!.slot] });
    }}>Add analysis input</Button></div>
    {calculations.map(c => <div key={c.slot} className="grid gap-2 rounded-md border p-3" aria-label={`Analysis ${c.alias}`}>
      <Field><FieldLabel htmlFor={`calculation-name-${c.slot}`}>Result name</FieldLabel><Input id={`calculation-name-${c.slot}`} value={c.alias} onChange={e => save({ ...c, alias: e.target.value })} /></Field>
      <Choice label={`Operation for ${c.alias}`} value={String(operations.findIndex(o => o.operation.kind === c.operation.kind && (o.operation.kind === "correlation" || c.operation.kind !== "correlation" && o.operation.output === c.operation.output)))} options={operations.map((o, i) => ({ value: String(i), label: o.label }))} onChange={v => {
        const operation = operations[Number(v)]!.operation;
        const next = { ...c, operation, inputSlots: operation.kind === "trend" ? [c.inputSlots[0]!] : [c.inputSlots[0]!, c.inputSlots[1] ?? c.inputSlots[0]!] };
        save({ ...next, bucketSeconds: scalarCalculation(next) ? c.bucketSeconds ?? 60 : undefined });
      }} />
      {c.inputSlots.map((slot, index) => <Choice key={index} label={`${c.alias} source ${index === 0 ? "A" : "B"}`} value={String(slot)} options={state.draft.inputs.map(i => ({ value: String(i.slot), label: i.alias }))} onChange={v => save({ ...c, inputSlots: c.inputSlots.map((s, j) => j === index ? Number(v) : s) })} />)}
      {scalarCalculation(c) ? <Field><FieldLabel htmlFor={`calculation-bucket-${c.slot}`}>Sampling interval (seconds)</FieldLabel><Input id={`calculation-bucket-${c.slot}`} type="number" min={1} value={c.bucketSeconds ?? ""} onChange={e => save({ ...c, bucketSeconds: Number(e.target.value) })} /><p className="text-xs text-muted-foreground">Produces one value per group. Choose Whole range in the preview and consuming query.</p></Field> : <p className="text-xs text-muted-foreground">{c.operation.kind === "trend" ? "Produces a time series." : "Uses the equation query’s time window and grouping."}</p>}
      {c.operation.kind === "set" ? <p className="text-xs text-muted-foreground">Approximate sets of the same identifiers. Intersection ratio divides by source B. Source filters apply before comparison.</p> : null}
      {c.operation.kind === "slo" ? <Field><FieldLabel htmlFor={`calculation-objective-${c.slot}`}>Objective (0–1)</FieldLabel><Input id={`calculation-objective-${c.slot}`} type="number" step="any" value={c.operation.objective} onChange={e => { if (c.operation.kind === "slo") save({ ...c, operation: { ...c.operation, objective: Number(e.target.value) } }); }} /></Field> : null}
      {c.operation.kind === "trend" && c.operation.output === "time_to_threshold" ? <Field><FieldLabel htmlFor={`calculation-threshold-${c.slot}`}>Upper threshold</FieldLabel><Input id={`calculation-threshold-${c.slot}`} type="number" value={c.operation.threshold ?? ""} onChange={e => { if (c.operation.kind === "trend") save({ ...c, operation: { ...c.operation, threshold: Number(e.target.value) } }); }} /></Field> : null}
      <div className="flex gap-2"><Button type="button" size="xs" variant="outline" onClick={() => onChange(saveCalculation(state, c, true))}>Use as output</Button><Button type="button" size="xs" variant="ghost" title="Removing an analysis clears a formula that uses it." onClick={() => onChange(removeCalculation(state, c.slot))}>Remove analysis</Button></div>
    </div>)}
  </section>;
}
