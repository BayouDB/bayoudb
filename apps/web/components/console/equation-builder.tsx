import Link from "next/link";
import { useMemo, type ReactNode } from "react";
import { Check, MoveRight, SquareFunction } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "@/components/ui/combobox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { aggregationsFor, type DerivedAuthoringState, type DerivedSourceVersion } from "@/lib/ui/derived-authoring-model";
import { chooseOperand, groupOperands, operations, type Operation } from "@/lib/ui/guided-equation";
import { MAX_DERIVED_DIMENSIONS } from "@/lib/db/metadata-types";
import { FieldPicker, SelectedFields } from "./field-picker";
import { AGGREGATION_LABELS } from "./derived-input-dialog";
import { AuthoringPanel } from "./wizard";

export type Calculation = Operation | "custom";

export function CalculationPicker({ value, onChange, hasCustomDraft }: {
  value: Calculation;
  onChange: (next: Calculation) => void;
  hasCustomDraft: boolean;
}) {
  const choice = "grid h-auto min-w-0 justify-start gap-0.5 px-2 py-2 text-left sm:gap-1 sm:px-3 aria-pressed:border-primary/70 aria-pressed:bg-primary/10 aria-pressed:text-primary sm:py-3";
  return (
    <div role="group" aria-label="Calculation"
      className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-[1.45fr_1fr_1.15fr_1fr_1fr_1fr]">
      <Button type="button" variant="outline" aria-label="Custom formula" aria-pressed={value === "custom"}
        className={`${choice} bg-surface-raised`} onClick={() => onChange("custom")}>
        <span className="flex items-center gap-1.5 text-xs font-semibold sm:text-sm">
          <SquareFunction className="text-primary max-[360px]:hidden" />Custom formula
        </span>
        <span className="text-xs font-normal opacity-85">
          {value !== "custom" && hasCustomDraft ? "Resume draft" : "Write your own"}
        </span>
      </Button>
      {(Object.keys(operations) as Operation[]).map(key => (
        <Button key={key} type="button" variant="outline" aria-pressed={value === key}
          aria-label={operations[key].name} className={choice} onClick={() => onChange(key)}>
          <span className="text-xs font-semibold sm:text-sm">{operations[key].name}</span>
          <code className="text-[10px] opacity-85 sm:text-xs">{operations[key].notation}</code>
        </Button>
      ))}
    </div>
  );
}

type Props = {
  state: DerivedAuthoringState;
  operation: Operation;
  catalog: DerivedSourceVersion[];
  status: "loading" | "error" | "ready";
  namespace: ReactNode;
  preview: ReactNode;
  onChange: (state: DerivedAuthoringState) => void;
  onCustomize: () => void;
  onRetry: () => void;
};

export function EquationBuilder({ state, operation, catalog, status, namespace, preview, onChange, onCustomize, onRetry }: Props) {
  const recipe = operations[operation];
  const sources = catalog.filter(source => source.isCurrent);
  const { inputs, outputDimensions } = state.draft;
  const [first, second] = inputs.map(input => catalog.find(source => source.sourceMetricVersionId === input.sourceMetricVersionId));
  const shared = useMemo(() => {
    if (!first || !second) return [];
    const available = new Set(second.labels);
    return first.labels.filter(label => available.has(label)).map(path => ({ path, kind: "Shared label", preview: "" }));
  }, [first, second]);
  const groups = outputDimensions.map(d => d.name);
  const toggle = (label: string) => onChange(groupOperands(state, groups.includes(label)
    ? groups.filter(g => g !== label) : [...groups, label]));
  return (
    <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <AuthoringPanel title={recipe.name} aside={namespace}>
        <p className="text-sm text-muted-foreground">{recipe.description}</p>
        {status === "error" ? <p role="alert">Could not load metrics. <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button></p>
          : status === "loading" ? <p role="status">Loading metrics…</p>
          : !sources.length ? <div className="grid justify-items-start gap-3 text-sm">
            <p>This namespace has no metrics yet. Create a metric from a matching event first, or change namespace.</p>
            <Link className={buttonVariants({ size: "sm" })} href={`/metrics/new?namespace=${state.draft.namespaceId}`}>New metric</Link>
          </div>
          : <>
            {([0, 1] as const).map(index => {
              const source = index === 0 ? first : second;
              const input = inputs[index];
              const options = source ? aggregationsFor(source.valueType).filter(a => a !== "percentile") : [];
              return <div key={index} className="grid min-w-0 gap-2">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <span className="grid size-6 place-items-center rounded bg-secondary font-mono text-xs">{index === 0 ? "A" : "B"}</span>
                  {recipe.roles[index]}
                  {source && <span className="ml-auto text-xs font-normal text-muted-foreground">v{source.version} · {source.granularitySeconds}s</span>}
                </div>
                <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_9rem]">
                  <Combobox items={sources} value={source ?? null} disabled={index === 1 && !first}
                    itemToStringLabel={item => item.definitionName}
                    isItemEqualToValue={(a, b) => a.sourceMetricVersionId === b.sourceMetricVersionId}
                    onValueChange={item => { if (item) onChange(chooseOperand(state, operation, index, item)); }}>
                    <ComboboxInput aria-label={`${recipe.roles[index]} metric`} placeholder="Find a metric…" className="min-w-0" />
                    <ComboboxContent>
                      <ComboboxEmpty>No matching metrics.</ComboboxEmpty>
                      <ComboboxList>{(item: DerivedSourceVersion) => <ComboboxItem key={item.definitionId} value={item}>
                        <span className="grid min-w-0 gap-1">
                          <span className="break-all font-mono text-xs">{item.definitionName}</span>
                          <span className="text-[11px] text-muted-foreground">{item.valueType} · {item.labels.slice(0, 3).join(", ") || "no labels"}{item.labels.length > 3 && ` +${item.labels.length - 3}`}</span>
                        </span>
                      </ComboboxItem>}</ComboboxList>
                    </ComboboxContent>
                  </Combobox>
                  {input && source && <Select items={options.map(value => ({ value, label: AGGREGATION_LABELS[value] }))}
                    value={input.aggregation} onValueChange={value => { if (value) onChange(chooseOperand(state, operation, index, source, value)); }}>
                    <SelectTrigger className="w-full" aria-label={`${recipe.roles[index]} aggregation`}><SelectValue /></SelectTrigger>
                    <SelectContent>{options.map(value => <SelectItem key={value} value={value}>{AGGREGATION_LABELS[value]}</SelectItem>)}</SelectContent>
                  </Select>}
                </div>
              </div>;
            })}
            {second && <div className="grid gap-2 border-t pt-4">
              <h3 className="text-sm font-medium">Group by shared labels</h3>
              <div className="flex flex-wrap gap-1.5">
                <Button variant={groups.length ? "outline" : "secondary"} size="sm" aria-pressed={!groups.length}
                  onClick={() => onChange(groupOperands(state, []))}>One series</Button>
                {shared.length > 8 ? <>
                  <FieldPicker paths={shared} multiple selected={groups} onChoose={toggle} maxSelected={MAX_DERIVED_DIMENSIONS} />
                  <SelectedFields selected={groups} onRemove={toggle} />
                </> : shared.map(({ path: label }) => {
                  const active = groups.includes(label);
                  return <Button key={label} size="sm" variant={active ? "secondary" : "outline"} aria-pressed={active}
                    onClick={() => toggle(label)}>
                    {active && <Check />}{label}
                  </Button>;
                })}
              </div>
              <p className="text-xs text-muted-foreground">{shared.length ? "Each group needs data from both metrics." : "No shared labels. Use a custom formula to map different labels."} Missing pairs are omitted.</p>
            </div>}
          </>}
      </AuthoringPanel>
      {second ? <div className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-surface-inset px-4 py-3">
          <code className="min-w-0 flex-1 basis-44 break-all text-sm text-primary">{state.formulaText}</code>
          <Button type="button" size="xs" variant="outline" onClick={onCustomize}>Edit formula</Button>
        </div>
        {preview}
      </div> : <AuthoringPanel title="How it works">
        <div className="grid gap-4 rounded-lg border bg-surface-inset p-5">
          <span className="text-xs font-medium text-muted-foreground">Example</span>
          <p className="text-sm">{recipe.example}</p>
          <div className="flex flex-wrap items-center gap-3">
            <code className="text-sm">{recipe.notation}</code><MoveRight className="size-4 text-muted-foreground" />
            <strong className="font-mono text-lg text-primary">{recipe.result}</strong>
          </div>
        </div>
        <p className="text-sm text-muted-foreground">Choose two metrics to preview the result on your data. Each input is summarized over the same time interval before the calculation runs.</p>
      </AuthoringPanel>}
    </div>
  );
}
