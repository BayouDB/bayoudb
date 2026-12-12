"use client";

import { useEffect, useState } from "react";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PayloadView } from "./payload-view";
import { ActualValuePreview } from "./zen-expression-result";
import { api, type Descriptor, type PreviewResult } from "./api";
import {
  definitionPayload,
  type DefinitionDraftModel,
} from "@/lib/ui/authoring-model";
import {
  metricExampleInScope,
  metricExampleLabel,
} from "@/lib/ui/metric-examples";
import type { DescriptorExample } from "@/lib/ui/descriptor-examples";
import { scheduleAuthoringValidation } from "./authoring-evidence";
import type {
  MetricExample,
  useMetricMatchingExamples,
} from "./use-metric-matching-examples";

export type ExampleResult =
  | { kind: "outside" }
  | { kind: "error"; message: string }
  | { kind: "preview"; value: PreviewResult };
export function useMetricExamples(
  draft: DefinitionDraftModel,
  examples: readonly DescriptorExample[],
  descriptors: Descriptor[],
  ready: boolean,
  refresh: number,
) {
  const [evidence, setEvidence] = useState<{
    key: string;
    results: Record<string, ExampleResult>;
  }>({ key: "", results: {} });
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  // Naming and activation do not change extraction. A temporary valid name
  // permits exact previews before the Review step asks for the metric's name.
  const model = {
    ...definitionPayload(draft),
    name: "metric_preview",
    enabled: false,
  };
  const key = JSON.stringify({
    model,
    examples,
    descriptors: descriptors.map((d) => ({
      id: d.id,
      enabled: d.enabled,
      selectors: d.selectors,
      timestampSource: d.timestampSource,
      timestampPath: d.timestampPath,
      timestampEncoding: d.timestampEncoding,
      timestampFailurePolicy: d.timestampFailurePolicy,
    })),
  });
  useEffect(() => {
    if (!ready || !examples.length) return;
    const controller = new AbortController();
    const cancel = scheduleAuthoringValidation(() => {
      setPendingKey(key);
      const {
        model,
        examples: inputs,
        descriptors: sources,
      } = JSON.parse(key) as {
        model: ReturnType<typeof definitionPayload>;
        examples: DescriptorExample[];
        descriptors: Descriptor[];
      };
      const results: Record<string, ExampleResult> = {};
      let next = 0;
      async function worker() {
        while (next < inputs.length && !controller.signal.aborted) {
          const example = inputs[next++]!;
          if (!metricExampleInScope(example.json, model.descriptors, sources)) {
            results[example.id] = { kind: "outside" };
            continue;
          }
          try {
            results[example.id] = {
              kind: "preview",
              value: await api<PreviewResult>(
                "/api/control/definitions/preview",
                {
                  method: "POST",
                  signal: controller.signal,
                  body: JSON.stringify({
                    draft: model,
                    eventJson: example.json,
                  }),
                },
              ),
            };
          } catch (cause) {
            if (!controller.signal.aborted)
              results[example.id] = {
                kind: "error",
                message:
                  cause instanceof Error ? cause.message : "Preview failed.",
              };
          }
        }
      }
      void Promise.all(
        Array.from({ length: Math.min(3, inputs.length) }, worker),
      ).then(() => {
        if (!controller.signal.aborted) {
          setEvidence({ key, results });
          setPendingKey(null);
        }
      });
    });
    return () => {
      cancel();
      controller.abort();
    };
  }, [key, ready, refresh, examples.length]);
  return {
    results: evidence.results,
    stale: evidence.key !== key,
    pending: pendingKey === key,
    current: evidence.key === key && ready,
  };
}

export function exampleResultText(result: ExampleResult | undefined): string {
  if (!result) return "Not tested";
  if (result.kind === "outside") return "Outside event scope";
  if (result.kind === "error") return result.message;
  const p = result.value;
  if (p.filter.outcome === "skipped") return "Excluded by filter";
  if (p.failure) return p.failure.message;
  const emitted = p.items.filter((row) => row.outcome === "emitted");
  return `${p.summary.emitted} measurement${p.summary.emitted === 1 ? "" : "s"}${
    emitted.length
      ? ` · ${emitted
          .slice(0, 3)
          .map((row) => (row.outcome === "emitted" ? row.value.value : ""))
          .join(", ")}`
      : ""
  }${p.summary.missed ? ` · ${p.summary.missed} missing` : ""}${p.summary.failed ? ` · ${p.summary.failed} failed` : ""}`;
}

export function readableUnixTime(seconds: number): string {
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString()
    : String(seconds);
}

export function MetricTestExamples({
  measuring = false,
  onTryZen,
  examples,
  activeId,
  onSelect,
  onRemove,
  onAdd,
  results,
  stale,
  pending,
  onTest,
  ready,
  matching,
}: {
  measuring?: boolean;
  onTryZen?: () => void;
  examples: MetricExample[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onRemove: (id: string) => void;
  onAdd: () => void;
  results: Record<string, ExampleResult>;
  stale: boolean;
  pending: boolean;
  onTest: () => void;
  ready: boolean;
  matching: ReturnType<typeof useMetricMatchingExamples>["matching"];
}) {
  const selected = examples.find((example) => example.id === activeId);
  const result = selected ? results[selected.id] : undefined;
  const preview = result?.kind === "preview" ? result.value : null;
  const showingOutput = ready || Boolean(result);
  const single = measuring && examples.length === 1;
  return (
    <Card
      role="complementary"
      className="min-w-0 gap-0 py-0"
      aria-label="Test examples"
    >
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 rounded-none border-b bg-surface-raised px-4 py-3">
        <h3 className="text-sm font-semibold">
          {measuring ? "Test events" : "Matching examples"}{" "}
          {examples.length > 1 && <span className="text-muted-foreground">· {examples.length}</span>}
        </h3>
        {measuring ? <Button size="xs" variant="outline" onClick={onAdd}>Try custom JSON</Button>
          : <Badge variant="off">{examples.some(example => !example.retained) ? "Custom" : "Automatic"}</Badge>}
      </CardHeader>
      <div className="grid min-w-0 gap-3 p-4">
        {onTryZen ? (
          <div className="grid justify-items-start gap-3 py-2 text-sm">
            <h4 className="font-medium">Try a calculation</h4>
            <p className="text-muted-foreground">Convert a checkout amount to cents. Edit the expression and watch the result change.</p>
            <div className="grid w-full gap-2 rounded-md border bg-surface-inset p-3 font-mono text-xs">
              <span className="text-muted-foreground">amount = 42.5</span>
              <span>amount * 100 <span className="text-primary">→ 4250</span></span>
            </div>
            <Button size="sm" variant="secondary" onClick={onTryZen}>Try checkout example</Button>
            <p className="text-xs text-muted-foreground">This example stays in the editor. It sends no traffic.</p>
          </div>
        ) : single && !selected?.retained ? null : measuring && !examples.length && matching.status === "incomplete" ? (
          <p className="text-muted-foreground text-sm">Paste custom JSON to test your logic now, or choose events to load matching samples.</p>
        ) : matching.status === "incomplete" ? (
          <p className="text-muted-foreground text-xs">
            Choose values for every index key, or explicitly use Any value.
            Matching examples will appear automatically.
          </p>
        ) : matching.status === "unavailable" ? (
          <p className="text-muted-foreground text-xs">
            Automatic examples require sample read permission. You can still try
            custom JSON or save a disabled metric.
          </p>
        ) : matching.status === "loading" ? (
          <p role="status" className="text-muted-foreground text-xs">
            Finding matching examples…
          </p>
        ) : matching.status === "ready" &&
          matching.retainedCount === 0 && examples.length === 0 &&
          !matching.limited ? (
          <p className="text-muted-foreground text-xs">
            No retained examples match this combination. Keep these values for
            future events, try custom JSON, or save disabled.
          </p>
        ) : matching.retainedCount > 0 ? (
          <p className="text-muted-foreground text-xs">
            {matching.retainedCount} retained{" "}
            {matching.retainedCount === 1 ? "example" : "examples"} across
            matching key combinations. Examples stay stable while you edit.
          </p>
        ) : null}
        {matching.warnings.length ? (
          <div role="alert" className="grid gap-1 text-status-warn text-xs">
            {matching.warnings.map((warning) => (
              <p key={warning}>{warning}</p>
            ))}
          </div>
        ) : null}
        {matching.limited && !(single && selected?.id === "selected") ? (
          <p className="text-muted-foreground text-xs">
            Some automatic examples are omitted because custom cases use the
            available space or duplicate them.
          </p>
        ) : null}
        {!measuring && <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            size="xs"
            variant="ghost"
            disabled={
              matching.status === "loading" ||
              matching.status === "unavailable" ||
              matching.status === "incomplete"
            }
            onClick={matching.refresh}
          >
            Refresh examples
          </Button>
          <Button size="xs" variant="outline" onClick={onAdd}>
            Try custom JSON
          </Button>
        </div>}
        {measuring && !single && matching.status !== "unavailable" && matching.status !== "incomplete" && <Button size="xs" variant="ghost" onClick={matching.refresh}>Refresh examples</Button>}
        {examples.length && (ready || Object.keys(results).length) ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge
              variant={pending || stale ? "off" : "ok"}
            >
              {pending || stale
                ? Object.keys(results).length ? "Previous results" : "Not tested"
                : "Current"}
            </Badge>
            <span className="flex items-center gap-2">
              {single && matching.status !== "unavailable" && matching.status !== "incomplete" && (
                <Button size="xs" variant="ghost" onClick={matching.refresh}>Refresh examples</Button>
              )}
              <Button size="xs" variant="ghost" disabled={!ready || pending} onClick={onTest}>
                Test now
              </Button>
            </span>
          </div>
        ) : null}
        <div
          className="grid max-h-64 gap-1 overflow-auto"
          aria-label="Example results"
        >
          {examples.map((example, index) => (
            <div key={example.id} className="flex min-w-0 items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                aria-pressed={example.id === activeId}
                onClick={() => onSelect(example.id)}
                className={`grid h-auto min-w-0 flex-1 items-start justify-stretch gap-1 rounded-md border p-2.5 text-left text-xs font-normal whitespace-normal ${example.id === activeId ? "border-ring/65 bg-accent" : "border-border bg-surface-inset hover:bg-control-hover"}`}
              >
                <code className="truncate">
                  {metricExampleLabel(example, index)}
                </code>
                {(!single || example.retained) && <span className="text-muted-foreground">
                  {example.retained
                    ? `${example.source} · ${new Date(example.retained.sampledAt).toLocaleString()}`
                    : `${example.source} · custom example`}
                </span>}
                {!single && (ready || results[example.id]) ? (
                  <span className="text-muted-foreground break-words">
                    {stale && results[example.id] ? "Previous: " : ""}
                    {exampleResultText(results[example.id])}
                  </span>
                ) : null}
              </Button>
              {!example.retained ? (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={`Remove example ${index + 1}`}
                  onClick={() => onRemove(example.id)}
                >
                  ×
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      </div>
      {selected ? (
        <section
          className="grid min-w-0 gap-3 border-t bg-surface-raised p-4"
          aria-label={showingOutput ? "Output preview" : "Selected event"}
        >
          <h4 className="text-xs font-semibold">
            {showingOutput ? "Output preview" : "Selected event"}
          </h4>
          {!single && <span className="text-muted-foreground text-xs">
            {selected.source} ·{" "}
            {stale && result ? "previous result" : "selected example"}
          </span>}
          {result?.kind === "error" ? (
            <p role="alert" className="text-status-warn break-words text-xs">
              {result.message}
            </p>
          ) : null}
          {result?.kind === "outside" ? (
            <p className="text-muted-foreground text-xs">
              This example does not match an active descriptor and its selected
              key values.
            </p>
          ) : null}
          {preview ? (
            <>
              {(!single || !preview.summary.emitted) && <p className="text-xs" role="status">
                {exampleResultText(result)}
              </p>}
              <ActualValuePreview actual={preview.failure?.actual} />
              {preview.rowSource.kind === "array" ? (
                <p className="text-muted-foreground text-xs">
                  1 event → {preview.rowSource.candidates} items →{" "}
                  {preview.summary.emitted} measurements
                </p>
              ) : null}
              <div
                className="grid max-h-64 gap-2 overflow-auto"
                aria-label="Extracted measurements"
              >
                {preview.items.map((row, index) => (
                  <div
                    key={index}
                    className="grid min-w-0 gap-1 rounded-md border bg-surface-inset p-3 text-xs"
                  >
                    {row.outcome === "emitted" ? (
                      <>
                        <span className="break-all font-mono text-2xl font-medium text-primary">
                          {row.value.value}
                        </span>
                        <span className="text-muted-foreground">
                          {row.value.type}
                          {row.itemIndex !== null
                            ? ` · item ${row.itemIndex + 1}`
                            : ""}
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {row.labels.length ? row.labels.map(l => <code key={l.name} className="break-all rounded bg-secondary px-2 py-1">
                            {single && preview.rowSource.kind !== "array" ? `${l.name} = ${l.value}` : `${l.name}=${l.value}`}
                          </code>) : <span className="text-muted-foreground">One series across all matches</span>}
                        </div>
                      </>
                    ) : (
                      <>
                        <span className="text-status-warn">
                          {row.itemIndex !== null
                            ? `Item ${row.itemIndex + 1}: `
                            : ""}
                          {row.failure.message}
                        </span>
                        <ActualValuePreview actual={row.failure.actual} />
                      </>
                    )}
                  </div>
                ))}
              </div>
              {preview.truncated ? (
                <p className="text-muted-foreground text-xs">
                  Showing the first 100 row outcomes.
                </p>
              ) : null}
              {preview.timestamp ? (
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
                  <dt className="text-muted-foreground">Event time</dt>
                  <dd>
                    {readableUnixTime(preview.timestamp.resolvedUnixSeconds)}
                  </dd>
                  <dt className="text-muted-foreground">Storage bucket</dt>
                  <dd>
                    {readableUnixTime(preview.timestamp.bucketUnixSeconds)} ·{" "}
                    {preview.timestamp.granularitySeconds}s
                  </dd>
                </dl>
              ) : null}
            </>
          ) : null}
          <details
            key={selected.id}
            open={single || (Boolean(selected.retained) && !showingOutput)}
            className="text-xs"
          >
            <summary className="text-muted-foreground cursor-pointer">
              View test event JSON
            </summary>
            <div className="mt-2 max-h-80 overflow-auto break-all">
              <PayloadView json={selected.json} label="Selected test event" />
            </div>
          </details>
        </section>
      ) : null}
      {examples.length > 0 && <p className="text-muted-foreground border-t px-4 py-3 text-[11px]">
        Results cover these examples only.
      </p>}
    </Card>
  );
}
