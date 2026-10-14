"use client";

import { ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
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
  return (
    <div className="min-w-0 border-t bg-surface-inset text-xs" aria-label="Expression result" aria-busy={busy}>
      <div className="flex h-10 items-center justify-between gap-3 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-medium">Result</span>
          <span className="text-muted-foreground font-mono">{value?.kind ?? (evaluation?.state === "values" ? evaluation.kind ?? "—" : "—")}</span>
        </div>
        <span role="status" className={`w-36 shrink-0 text-right ${compatible === false && !busy ? "text-status-warn" : "text-muted-foreground"}`}>
          {status}
        </span>
      </div>
      <div className={`${expanded ? "h-32" : "h-16"} overflow-auto px-3 pb-3`} aria-label="Returned value">
        {value ? (
          <pre className="whitespace-pre-wrap break-all font-mono leading-relaxed">{value.text}</pre>
        ) : evaluation?.state === "values" ? (
          <p className="break-words font-mono leading-relaxed">{evaluation.text}</p>
        ) : evaluation?.state === "missing" ? (
          <p className={previous ? "text-muted-foreground" : "text-status-warn"}>Returned null or a missing field; no measurement value.</p>
        ) : evaluation?.state === "error" || evaluation?.state === "invalid" ? (
          <p className={`break-words leading-relaxed ${previous ? "text-muted-foreground" : "text-status-warn"}`}>{evaluation.message}</p>
        ) : (
          <p className="text-muted-foreground leading-relaxed">{!hasExample ? "Attach a test example to see the returned value and type." : !hasExpression ? "Write an expression to see its result." : "The result will appear when you pause typing."}</p>
        )}
      </div>
      <Collapsible>
        <div className="flex h-9 items-center justify-between gap-2 border-t px-2">
          <CollapsibleTrigger render={<Button variant="ghost" size="xs" />}>
            <ChevronRight className="size-3" /> Result details
          </CollapsibleTrigger>
          <span className="text-muted-foreground pr-1 text-[11px]">{value?.truncated ? "Value preview truncated." : "Selected example"}</span>
        </div>
        <CollapsibleContent className="border-t px-3 py-3">
          <p className="text-muted-foreground leading-relaxed">{previous ? "This is the previous expression's output, not evidence for the current expression." : detail}</p>
        </CollapsibleContent>
      </Collapsible>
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
