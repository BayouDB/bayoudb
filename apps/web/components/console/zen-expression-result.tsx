"use client";

import { useMemo } from "react";
import { Maximize2 } from "lucide-react";
import { parse, stringify } from "lossless-json";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { formatJson, highlightJson } from "./payload-view";
import { incompatibleValueMessage, type EvaluatedValue } from "@/lib/zen/result";
import type { ExpressionReadout } from "./path-field";

export function ZenExpressionResult({ evaluation, expected, hasExample, hasExpression, pending = false, expanded = false }: {
  evaluation?: ExpressionReadout | null;
  expected: "number" | "string" | "boolean" | "array";
  hasExample?: boolean;
  hasExpression: boolean;
  pending?: boolean;
  expanded?: boolean;
}) {
  const value = evaluation?.state === "value" ? evaluation : null;
  const previous = Boolean(evaluation?.stale);
  const busy = pending || previous;
  const nonObjectItems = expected === "array" && value?.discovery ? Math.max(0, (value.discovery.candidates ?? 0) - value.discovery.itemObjects) : 0;
  const compatible = value ? value.kind === expected && nonObjectItems === 0
    : evaluation?.state === "values" ? evaluation.kind === expected && !evaluation.failed && !evaluation.missing : null;
  const status = previous ? "Previous result" : busy ? "Updating" : compatible === true ? "Compatible"
    : compatible === false ? (nonObjectItems ? "Check array items" : evaluation?.state === "values" ? "Check item results" : `Requires ${expected}`)
    : evaluation?.state === "missing" ? "No value"
    : evaluation?.state === "error" ? "Evaluation failed"
    : evaluation?.state === "invalid" ? "Syntax needs attention" : "Not evaluated";
  const detail = nonObjectItems ? `${nonObjectItems} selected items are not objects and cannot produce measurements. Valid object siblings are still processed.` : value && compatible === false
    ? incompatibleValueMessage(value.kind, expected)
    : expected === "array" ? "This array source expects an array of objects. Each selected object is available as item. Results describe the selected example only." : `This ${expected === "boolean" ? "event filter" : "measurement"} expects ${expected === "boolean" ? "true or false" : `a ${expected}`}. Results describe the selected example only.`;
  const output = useMemo(() => {
    if (!value) return null;
    // Never round numeric text, and tolerate server previews cut off mid-JSON.
    const pretty = formatJson(value.text) ?? value.text;
    let compact = value.text;
    try { compact = stringify(parse(value.text)) ?? value.text; } catch { /* Truncated preview: preserve verbatim. */ }
    return { pretty, compact };
  }, [value]);
  const explanation = previous ? "This is the previous expression's output, not evidence for the current expression." : busy ? "Updating the result for the current expression. This output is not yet current evidence." : detail;
  const message = evaluation?.state === "values" ? evaluation.text
    : evaluation?.state === "missing" ? "Returned null or a missing field; no measurement value."
    : evaluation?.state === "error" || evaluation?.state === "invalid" ? evaluation.message
    : !hasExample ? "Attach a test example to see the returned value and type."
    : !hasExpression ? "Write an expression to see its result." : "The result will appear when you pause typing.";
  return (
    <div className="min-w-0 border-t bg-surface-inset text-xs" aria-label="Expression result" aria-busy={busy}>
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-medium">Result</span>
          <span className="text-muted-foreground font-mono">{value?.kind ?? (evaluation?.state === "values" ? evaluation.kind ?? "—" : "—")}</span>
        </div>
        <div className="ml-auto flex items-center gap-3">
          <span role="status" className={compatible === false && !busy ? "text-status-warn" : "text-muted-foreground"}>
            {status}
          </span>
          <Dialog>
            <DialogTrigger render={<Button variant="ghost" size="xs" />}>
              <Maximize2 className="size-3" /> Inspect result
            </DialogTrigger>
            <DialogContent className="grid h-[min(44rem,85dvh)] grid-rows-[auto_minmax(0,1fr)_auto] gap-4 sm:max-w-3xl">
              <DialogHeader className="pr-8">
                <DialogTitle>Expression result</DialogTitle>
                <DialogDescription>
                  {value?.kind ?? (evaluation?.state === "values" ? "Item results" : "Selected example")} · {status}
                </DialogDescription>
              </DialogHeader>
              <div className="min-h-0 overflow-auto rounded-md border bg-surface-inset p-4 sm:p-5" tabIndex={0} role="region" aria-label="Inspected output">
                {output ? <pre className="whitespace-pre-wrap break-words font-mono text-sm leading-7">{highlightJson(output.pretty)}</pre>
                  : <p className="text-sm leading-relaxed">{message}</p>}
              </div>
              <div className="grid gap-2 text-sm leading-relaxed">
                <p className="text-muted-foreground">{explanation}</p>
                {value?.truncated ? <p className="text-status-warn">Value preview truncated. Only the bounded preview is available, not the entire returned value.</p> : null}
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </div>
      <div className={`${expanded ? "h-32" : "h-16"} overflow-auto px-3 pb-3`} aria-label="Returned value">
        {output ? (
          <pre className="whitespace-pre-wrap break-words font-mono leading-relaxed">{highlightJson(expanded ? output.pretty : output.compact)}</pre>
        ) : (
          <p className={`break-words leading-relaxed ${!busy && (evaluation?.state === "error" || evaluation?.state === "invalid" || evaluation?.state === "missing") ? "text-status-warn" : "text-muted-foreground"}`}>{message}</p>
        )}
      </div>
      {value?.truncated ? <p className="text-muted-foreground px-3 pb-2 text-[11px]">Value preview truncated.</p> : null}
    </div>
  );
}

/** Shared bounded preview for incompatible full-definition outputs. */
export function ActualValuePreview({ actual }: { actual?: EvaluatedValue }) {
  if (!actual) return null;
  return <div className="grid gap-1 text-xs">
    <span className="text-muted-foreground">Returned {actual.kind}</span>
    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono">{actual.text}</pre>
    {actual.truncated ? <span className="text-muted-foreground">Value preview truncated.</span> : null}
  </div>;
}
