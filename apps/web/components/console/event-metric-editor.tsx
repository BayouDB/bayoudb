import { useMemo, type ReactNode } from "react";
import { ArrowLeft, Check, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel, FieldDescription } from "@/components/ui/field";
import { fieldLimitNotice, FieldPicker, SelectedFields } from "./field-picker";
import type { DefinitionDraftModel } from "@/lib/ui/authoring-model";
import { canMeasure } from "@/lib/ui/event-metric";
import type { PayloadPath } from "@/lib/ui/payload-paths";
import { exampleResultText, type ExampleResult } from "./metric-test-examples";
import { PayloadView } from "./payload-view";
import { Surface, View, ViewHeader } from "./primitives";
import { AuthoringPanel } from "./wizard";

type Props = {
  draft: DefinitionDraftModel;
  paths: PayloadPath[];
  limited?: boolean;
  json: string;
  scope: ReactNode;
  identity: ReactNode;
  actions: ReactNode;
  time: string;
  result?: ExampleResult;
  error: string | null;
  onMeasure: (expression: string) => void;
  onToggleLabel: (path: string) => void;
  onEdit: (step: number) => void;
  onClose: () => void;
  onRetry: () => void;
};

export function EventMetricEditor({ draft, paths, limited, json, scope, identity, actions, time, result, error,
  onMeasure, onToggleLabel, onEdit, onClose, onRetry }: Props) {
  const fields = useMemo(() => paths.filter(canMeasure), [paths]);
  const labels = useMemo(() => paths.filter(f => f.leaf && f.kind !== "null"), [paths]);
  const selected = draft.labels.map(label => label.path);
  const count = draft.valueExpression === "1";
  const row = result?.kind === "preview" ? result.value.items[0] : undefined;
  return <View hasToolbar={false}>
    <ViewHeader title="New metric" caption="Check what one matching event will produce." actions={<>
      <Button variant="ghost" size="sm" onClick={onClose}><ArrowLeft />Back to events</Button>
      <Button variant="outline" size="sm" onClick={() => onEdit(1)}><SlidersHorizontal />Open full editor</Button>
    </>} />
    <div className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto]">
      <Surface label="Metric from event" pad>
        <div className="mx-auto grid max-w-6xl items-start gap-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
          <AuthoringPanel title="What to collect">
            <div className="grid items-start gap-4 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">{identity}</div>
            <div className="grid gap-2 rounded-lg border bg-background/60 px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">Matching events</h3>
                <Button variant="link" size="xs" onClick={() => onEdit(0)}>Edit rules</Button>
              </div>
              {scope}
            </div>
            <Field>
              <FieldLabel>For each match</FieldLabel>
              <div className="grid gap-2 sm:grid-cols-[auto_minmax(0,1fr)]">
                <Button size="sm" variant={count ? "secondary" : "outline"} aria-pressed={count} onClick={() => onMeasure("1")}>
                  {count && <Check />}Count events
                </Button>
                {fields.length > 0 && <FieldPicker paths={fields} selected={count ? [] : [draft.valueExpression]} onChoose={onMeasure} />}
              </div>
              {limited && <FieldDescription>{fieldLimitNotice}</FieldDescription>}
              <FieldDescription>{draft.valueExpression === "1" ? "Each matching event adds one to the count."
                : draft.valueType === "numeric" ? "Collect a number to track averages, totals and percentiles."
                : "Collect text to track counts and distinct values."}</FieldDescription>
            </Field>
            {labels.length > 0 && <Field>
              <FieldLabel>Group by <span className="font-normal text-muted-foreground">Optional</span></FieldLabel>
              <FieldDescription>Each combination creates a separate series. Try region or platform. Avoid unique IDs.</FieldDescription>
              {labels.length > 8 ? <>
                <SelectedFields selected={selected} onRemove={onToggleLabel} />
                <FieldPicker paths={labels} selected={selected} multiple onChoose={onToggleLabel} />
              </> : <div className="flex flex-wrap gap-1.5">
                {labels.map(({ path, preview }) => {
                  const active = selected.includes(path);
                  return <Button key={path} size="sm" variant={active ? "secondary" : "outline"} aria-pressed={active}
                    className="max-w-full font-mono text-xs" title={preview} onClick={() => onToggleLabel(path)}>
                    {active && <Check />}<span className="truncate">{path}</span>
                  </Button>;
                })}
              </div>}
            </Field>}
            <p className="border-t pt-4 text-xs text-muted-foreground">Use the full editor for expressions, filters, array items, time settings or backfill.</p>
          </AuthoringPanel>
          <AuthoringPanel title="Sample result" aside={<Button variant="ghost" size="xs" onClick={onRetry}>Test again</Button>}>
            <div className="grid gap-3 rounded-lg border bg-background/60 p-4" aria-live="polite">
              <code className="break-all text-xs text-muted-foreground">{draft.name || "Untitled metric"}</code>
              {row?.outcome === "emitted" ? <>
                <div className="flex flex-wrap items-baseline gap-2">
                  <strong className="break-all font-mono text-3xl text-primary">{row.value.value || '""'}</strong>
                  <span className="text-xs text-muted-foreground">{row.value.type === "numeric" ? "number" : "text"}</span>
                </div>
                <div className="flex flex-wrap gap-2 text-xs">
                  {row.labels.length ? row.labels.map(label => <code key={label.name} className="break-all rounded bg-secondary px-2 py-1">{label.name} = {label.value}</code>) : "One series across all matches"}
                </div>
              </> : <p className="text-sm">{row ? row.failure.message : result ? exampleResultText(result) : error || "Testing this event…"}</p>}
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 text-xs">
              <dt className="text-muted-foreground">Time bucket</dt><dd>{draft.granularitySeconds} seconds</dd>
              <dt className="text-muted-foreground">Timestamp</dt><dd className="break-all">{time}</dd>
            </dl>
            <div className="grid min-w-0 gap-2">
              <h3 className="text-sm font-medium">Selected event</h3>
              <div className="max-h-60 overflow-auto"><PayloadView highlight={count ? undefined : draft.valueExpression} json={json} label="Selected event payload" /></div>
            </div>
          </AuthoringPanel>
        </div>
      </Surface>
      <footer className="flex flex-wrap items-center justify-end gap-2 border-t bg-card px-(--gutter) py-3">
        <p className="mr-auto text-xs text-muted-foreground" role="status">{error || "Collection starts with new events after activation."}</p>
        {actions}
      </footer>
    </div>
  </View>;
}
