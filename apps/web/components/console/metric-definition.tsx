"use client";

import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { Definition } from "./api";

function ExtractionStep({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return <li className="relative grid min-w-0 grid-cols-[1.5rem_minmax(0,1fr)] gap-3 pb-6 last:pb-0 before:absolute before:top-7 before:bottom-1 before:left-3 before:border-l before:border-border last:before:hidden">
    <span aria-hidden="true" className="bg-surface-raised text-muted-foreground flex size-6 items-center justify-center rounded-full border font-mono text-[11px]">{number}</span>
    <section className="grid min-w-0 gap-2 pt-0.5" aria-label={title}>
      <h3 className="text-xs font-semibold">{title}</h3>
      {children}
    </section>
  </li>;
}

function Expression({ children }: { children: string }) {
  return <pre className="bg-surface-inset min-w-0 whitespace-pre-wrap rounded-md border px-3 py-2.5 font-mono text-xs leading-relaxed [overflow-wrap:anywhere]"><code>{children}</code></pre>;
}

export function MetricDefinition({ metric }: { metric: Definition }) {
  const array = metric.rowSource.kind === "array";
  return <div className="grid min-w-0 gap-4 text-xs">
    <ol aria-label="How this metric extracts data" className="min-w-0">
      <ExtractionStep number={1} title="Match events">
        <div aria-label="Descriptor associations" className="grid gap-2">
          {metric.descriptors.length ? metric.descriptors.map((association, index) => <div key={association.id} className="grid gap-2">
            {index > 0 ? <span className="text-muted-foreground text-[11px]">or from</span> : null}
            <div className="bg-surface-raised grid min-w-0 gap-2 rounded-md border px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium [overflow-wrap:anywhere]">{association.name}</span>
                <span className="text-muted-foreground text-[11px]">descriptor</span>
                {!association.enabled ? <Badge variant="warn">Disabled</Badge> : null}
              </div>
              {association.keyBinding?.length ? <div className="grid gap-1.5">
                {association.keyBinding.map(({ path, values }, bindingIndex) => <div key={path} className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
                  <span className="text-muted-foreground w-9 shrink-0">{bindingIndex ? "and" : "where"}</span>
                  <code className="[overflow-wrap:anywhere]">{path}</code>
                  <span className="text-muted-foreground">is</span>
                  {values.map((scalar, valueIndex) => <span key={valueIndex} className="inline-flex min-w-0 items-baseline gap-1.5">
                    {valueIndex > 0 ? <span className="text-muted-foreground">or</span> : null}
                    <code className="text-foreground [overflow-wrap:anywhere]">{scalar.type === "null" ? "null" : scalar.type === "string" ? JSON.stringify(scalar.value) : String(scalar.value)}</code>
                  </span>)}
                </div>)}
              </div> : <p className="text-muted-foreground">All events matched by this descriptor.</p>}
            </div>
          </div>) : <p className="text-muted-foreground">No active descriptor. This metric is not collecting events.</p>}
        </div>
        {metric.filterExpression ? <div className="mt-1 grid gap-1.5">
          <p className="text-muted-foreground">Then keep only events where this filter is true</p>
          <Expression>{metric.filterExpression}</Expression>
        </div> : null}
      </ExtractionStep>

      <ExtractionStep number={2} title={array ? "Extract each item" : "Extract a value"}>
        <p className="text-muted-foreground">
          {metric.rowSource.kind === "array"
            ? <>Read each object in <code className="text-foreground [overflow-wrap:anywhere]">{metric.rowSource.expression}</code>. Extract one {metric.valueType === "string" ? "string" : "number"} per item.</>
            : <>Extract one {metric.valueType === "string" ? "string" : "number"} from each matching event.</>}
        </p>
        <Expression>{metric.valueExpression}</Expression>
        {array ? <p className="text-muted-foreground text-[11px]"><code>item</code> is the current array object; <code>event</code> is the original event.</p> : null}
      </ExtractionStep>

      <ExtractionStep number={3} title="Group observations">
        <div aria-label="Labels" className="grid gap-2">
          {metric.labels.length ? <>
            <p className="text-muted-foreground">Each combination of label values forms a separate series.</p>
            <div className="overflow-hidden rounded-md border">
              <table className="w-full table-fixed text-left text-xs">
                <caption className="sr-only">Label sources</caption>
                <thead className="bg-surface-raised text-muted-foreground"><tr><th className="w-1/3 px-3 py-2 font-medium">Label</th><th className="px-3 py-2 font-medium">Read from</th></tr></thead>
                <tbody>{metric.labels.map((label) => <tr key={label.name} className="border-t">
                  <td className="px-3 py-2 align-top font-mono [overflow-wrap:anywhere]">{label.name}</td>
                  <td className="px-3 py-2"><span className="flex flex-wrap items-baseline gap-x-2 gap-y-1"><span className="text-muted-foreground text-[11px]">{label.source === "item" ? "Item" : "Event"}</span><code className="[overflow-wrap:anywhere]">{label.path}</code></span></td>
                </tr>)}</tbody>
              </table>
            </div>
          </> : <p className="text-muted-foreground">No labels. All observations share one series.</p>}
        </div>
        <p className="text-muted-foreground">Store in <span className="text-foreground">{metric.granularitySeconds}-second buckets</span>.</p>
      </ExtractionStep>
    </ol>

    <Collapsible className="border-t pt-2">
      <CollapsibleTrigger render={<Button variant="ghost" size="xs" className="group text-muted-foreground" />}>
        <ChevronDownIcon className="size-3.5 group-data-panel-open:rotate-180" /> Timing details
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-2 px-2 pt-2 text-xs">
        <p>{metric.timestampSource === null
          ? "Event time follows the descriptor’s timestamp policy."
          : metric.timestampSource === "wall_clock"
            ? "Event time is when the event arrives."
            : <>Event time comes from <code className="[overflow-wrap:anywhere]">{metric.timestampPath}</code> ({metric.timestampEncoding}).</>}</p>
        {metric.timestampSource === "field" ? <p className="text-muted-foreground">{metric.timestampFailurePolicy === "reject_output" ? "If the timestamp is invalid, no observations are stored for the event." : "If the timestamp is invalid, use the event’s arrival time."}</p> : null}
        {array ? <p className="text-muted-foreground">Every item from an event uses the same timestamp and bucket.</p> : null}
      </CollapsibleContent>
    </Collapsible>
  </div>;
}
