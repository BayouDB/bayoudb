import { useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fieldLimitNotice, useFieldPage } from "./field-picker";
import { canMeasure } from "@/lib/ui/event-metric";
import { BROWSE_PATH_LIMIT, payloadPaths, type PayloadPath } from "@/lib/ui/payload-paths";

export function EventFields({ json, onMeasure }: { json: string; onMeasure?: (field: PayloadPath) => void }) {
  const { paths, error, limited } = useMemo(() => payloadPaths(json, BROWSE_PATH_LIMIT), [json]);
  const { visible, controls } = useFieldPage(paths, "Search fields");
  return <div className="grid min-w-0 gap-3 pt-2">
    {controls}
    {limited && <p className="text-xs text-muted-foreground">{fieldLimitNotice}</p>}
    {visible.length === 0 && <p className="text-sm text-muted-foreground">{error || (paths.length ? "No matching fields." : "No fields to show. Check the raw payload.")}</p>}
    <dl className="min-w-0 divide-y">
      {visible.map(field => <div key={field.path} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_5.5rem]">
        <dt className="grid min-w-0 gap-0.5">
          <code className="break-all text-xs font-medium">{field.path}</code>
          <span className="text-[11px] text-muted-foreground">{field.kind}</span>
        </dt>
        <dd className={`break-all font-mono text-xs max-sm:col-start-1 ${field.kind === "number" ? "text-primary" : field.kind === "string" ? "text-syntax-string" : "text-muted-foreground"}`}>{field.preview}</dd>
        {onMeasure && canMeasure(field) && <dd className="justify-self-end max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1">
          <Button variant="outline" size="xs" aria-label={`Measure ${field.path}`} onClick={() => onMeasure(field)}>Measure<ArrowUpRight /></Button>
        </dd>}
      </div>)}
    </dl>
    {onMeasure && paths.some(field => field.kind === "array") && <p className="text-xs text-muted-foreground">Use the full editor to measure each item in an array.</p>}
  </div>;
}
