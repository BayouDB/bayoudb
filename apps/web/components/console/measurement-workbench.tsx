import { useRef, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Braces, Check, CodeXml, Hash, ListFilter } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { PayloadPath } from "@/lib/ui/payload-paths";
import { FieldPicker, SelectedFields } from "./field-picker";
import { AuthoringPanel } from "./wizard";

export type MeasurementMode = "field" | "expression" | "count";

type Props = {
  mode: MeasurementMode;
  onMode: (mode: MeasurementMode) => void;
  arrayMode: boolean;
  onSource: (source: "event" | "array") => void;
  onFilter: () => void;
  filter: ReactNode;
  arraySource: ReactNode;
  measurement: ReactNode;
  valueType: ReactNode;
  groupingFields: PayloadPath[];
  selected: string[];
  onToggleLabel: (path: string) => void;
  labelEditor: ReactNode;
  timing: ReactNode;
  examples: ReactNode;
  identity?: ReactNode;
};

export function MeasurementWorkbench({
  mode, onMode, arrayMode, onSource, onFilter, filter, arraySource, measurement,
  valueType, groupingFields, selected, onToggleLabel, labelEditor, timing, examples, identity,
}: Props) {
  const editor = useRef<HTMLDivElement>(null);
  const tests = useRef<HTMLDivElement>(null);
  function jumpTo(target: HTMLDivElement | null) {
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "start" });
  }
  const choices = [
    { value: "field", label: "Field value", Icon: Braces },
    { value: "expression", label: "Zen expression", Icon: CodeXml },
    { value: "count", label: arrayMode ? "Count items" : "Count events", Icon: Hash },
  ] as const;

  return (
    <div ref={editor} tabIndex={-1} className="grid min-w-0 scroll-mt-3 items-start gap-5 outline-none lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] lg:has-[[data-editor-expanded=true]]:grid-cols-1">
      <AuthoringPanel title="Measurement" aside={
        <>
        <Button size="xs" variant="ghost" className="lg:hidden" onClick={() => jumpTo(tests.current)}>
          Test events <ArrowDown />
        </Button>
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup aria-label="Measurement row source" value={[arrayMode ? "array" : "event"]}
            onValueChange={([next]) => { if (next === "array" || next === "event") onSource(next); }}
            size="sm" variant="outline" spacing={0}>
            <ToggleGroupItem value="event">Each event</ToggleGroupItem>
            <ToggleGroupItem value="array">Each array item</ToggleGroupItem>
          </ToggleGroup>
          {!filter && <Button size="xs" variant="outline" onClick={onFilter}><ListFilter />Add event filter</Button>}
        </div>
        </>
      }>
        <div className="grid grid-cols-3 gap-1 rounded-lg border bg-surface-inset p-1" role="group" aria-label="Measurement input">
          {choices.map(({ value, label, Icon }) => (
            <Button key={value} variant="ghost" aria-pressed={mode === value} onClick={() => onMode(value)}
              className="h-auto min-w-0 gap-1.5 px-1 py-2 text-xs whitespace-normal aria-pressed:bg-primary/15 aria-pressed:text-primary sm:text-sm">
              <Icon className="max-sm:hidden" />{label}
            </Button>
          ))}
        </div>
        {filter}
        {arraySource}
        {measurement}
        {mode !== "count" && valueType}
        <div className="grid min-w-0 gap-3 border-t pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">Group by <span className="text-xs font-normal text-muted-foreground">Optional</span></h3>
            {groupingFields.length > 8 && <FieldPicker paths={groupingFields} selected={selected} multiple onChoose={onToggleLabel} />}
          </div>
          <p className="text-xs text-muted-foreground">Each combination creates a series. Try region or platform. Avoid unique IDs.</p>
          {groupingFields.length > 8 ? <SelectedFields selected={selected} onRemove={onToggleLabel} /> : (
            <div className="flex flex-wrap gap-1.5">
              {groupingFields.map(({ path, preview }) => {
                const active = selected.includes(path);
                return <Button key={path} size="sm" variant={active ? "secondary" : "outline"} aria-pressed={active}
                  className="max-w-full font-mono text-xs" title={preview} onClick={() => onToggleLabel(path)}>
                  {active && <Check />}<span className="truncate">{path}</span>
                </Button>;
              })}
            </div>
          )}
          {labelEditor}
        </div>
        {timing}
        {identity && <div className="grid gap-3 border-t pt-4 sm:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">{identity}</div>}
      </AuthoringPanel>
      <div ref={tests} tabIndex={-1} className="grid min-w-0 scroll-mt-3 gap-2 outline-none lg:sticky lg:top-4">
        <Button size="xs" variant="ghost" className="justify-self-start lg:hidden" onClick={() => jumpTo(editor.current)}>
          <ArrowUp /> Back to measurement
        </Button>
        {examples}
      </div>
    </div>
  );
}
