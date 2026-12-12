"use client";

import { useQueryClient } from "@tanstack/react-query";
import { CheckIcon, XIcon } from "lucide-react";
import CodeEditor from "react-simple-code-editor";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { TestEventResult } from "@/lib/ui/first-run";

import { api } from "./api";
import { formatJson, highlightJson } from "./payload-view";
import { useFirstRun } from "./first-run-provider";

function parseEventJson(json: string): Record<string, unknown> | null {
  try {
    const event: unknown = JSON.parse(json);
    if (typeof event !== "object" || event === null || Array.isArray(event)) return null;
    return event as Record<string, unknown>;
  } catch {
    return null;
  }
}

export type TestEventTraceStep = {
  label: "Accepted" | "Matched" | "Extracted" | "Stored / retained";
  text: string;
  tone: "ok" | "warn" | "danger" | "off";
};

export function testEventTrace(
  receipt: TestEventResult | null,
  retainedKeyHash: string | null = null,
): TestEventTraceStep[] {
  if (!receipt) return [
    { label: "Accepted", text: "Not sent", tone: "off" },
    { label: "Matched", text: "Waiting", tone: "off" },
    { label: "Extracted", text: "Waiting", tone: "off" },
    { label: "Stored / retained", text: "Waiting", tone: "off" },
  ];
  if (receipt.outcome === "not_ready") return [
    { label: "Accepted", text: "Not sent; waiting for the engine snapshot", tone: "warn" },
    { label: "Matched", text: "Not evaluated", tone: "off" },
    { label: "Extracted", text: "Not evaluated", tone: "off" },
    { label: "Stored / retained", text: "Nothing stored", tone: "off" },
  ];
  if (receipt.outcome === "rejected") return [
    { label: "Accepted", text: `Rejected: ${receipt.message}`, tone: "danger" },
    { label: "Matched", text: "Not evaluated", tone: "off" },
    { label: "Extracted", text: "Not evaluated", tone: "off" },
    { label: "Stored / retained", text: "Nothing stored", tone: "off" },
  ];
  const diagnostics = receipt.report.diagnostics;
  const target = diagnostics.target;
  const sample = diagnostics.target_sample;
  const storage = target
    ? [
      target.rows_committed ? `${target.rows_committed} committed` : null,
      target.rows_buffered ? `${target.rows_buffered} buffered` : null,
      target.rows_failed ? `${target.rows_failed} failed` : null,
      target.rows_unwritable ? `${target.rows_unwritable} unwritable` : null,
    ].filter((value): value is string => value !== null)
    : [`${receipt.report.rows} row${receipt.report.rows === 1 ? "" : "s"} planned`];
  const retained = sample?.outcome === "planned" && sample.key_hash === retainedKeyHash
    ? "retained sample confirmed"
    : sample?.outcome === "planned"
      ? "retained sample planned"
      : sample ? `sample ${sample.outcome.replaceAll("_", " ")}` : diagnostics.planned_sample_count ? "sample planned" : "not retained";
  return [
    { label: "Accepted", text: `${receipt.report.accepted} event${receipt.report.accepted === 1 ? "" : "s"} accepted`, tone: "ok" },
    {
      label: "Matched",
      text: diagnostics.descriptor_matches ? `${diagnostics.descriptor_matches} descriptor match${diagnostics.descriptor_matches === 1 ? "" : "es"}` : "No descriptor matched",
      tone: diagnostics.descriptor_matches ? "ok" : "warn",
    },
    {
      label: "Extracted",
      text: target
        ? `${target.outcome.replaceAll("_", " ")} · ${target.rows_planned} target row${target.rows_planned === 1 ? "" : "s"} planned`
        : `${diagnostics.candidate_evaluations} candidate evaluation${diagnostics.candidate_evaluations === 1 ? "" : "s"}`,
      tone: target?.outcome === "row_planned" || (!target && diagnostics.candidate_evaluations > 0) ? "ok" : "warn",
    },
    {
      label: "Stored / retained",
      text: `${storage.join(" · ") || "No target rows committed"} · ${retained}`,
      tone: target?.rows_committed || retained.includes("confirmed") ? "ok" : target?.rows_failed || target?.rows_unwritable ? "danger" : "warn",
    },
  ];
}

function receiptNotice(receipt: TestEventResult | null, pending: boolean): React.ReactNode {
  if (pending) {
    return <Alert variant="info" aria-live="polite"><AlertTitle>Sending test event</AlertTitle><AlertDescription>Checking engine readiness, then processing this event once.</AlertDescription></Alert>;
  }
  if (!receipt) return null;
  if (receipt.outcome === "not_ready") {
    return <Alert variant="warn" aria-live="polite"><AlertTitle>Engine update still pending</AlertTitle><AlertDescription>Wait a moment for the latest metric configuration, then send this event again.</AlertDescription></Alert>;
  }
  if (receipt.outcome === "rejected") {
    return <Alert variant="danger" role="alert"><AlertTitle>Test event rejected</AlertTitle><AlertDescription>{receipt.message}</AlertDescription></Alert>;
  }
  const target = receipt.report.diagnostics.target;
  const storage = target
    ? `${target.rows_committed} target row${target.rows_committed === 1 ? "" : "s"} committed`
    : `${receipt.report.rows} row${receipt.report.rows === 1 ? "" : "s"} planned`;
  return <Alert variant="ok" aria-live="polite"><AlertTitle>Test event accepted</AlertTitle><AlertDescription>{`${receipt.report.accepted} event accepted · ${storage}`}</AlertDescription></Alert>;
}

export function TestEventDrawer() {
  const firstRun = useFirstRun();
  const queryClient = useQueryClient();
  const [eventJson, setEventJson] = useState(firstRun.seed?.eventJson ?? "{}");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const eventRef = useRef<HTMLTextAreaElement>(null);

  const { isOpen, receipt, seed, setSeed } = firstRun;
  useEffect(() => {
    const sample = receipt?.outcome === "report" ? receipt.report.diagnostics.target_sample : undefined;
    if (!isOpen || sample?.outcome !== "planned" || !sample.key_hash || !seed?.descriptorId || seed.keyHash === sample.key_hash) return;
    let attempts = 0;
    let cancelled = false;
    const descriptorId = seed.descriptorId;
    const keyHash = sample.key_hash;
    const timer = setInterval(() => {
      attempts += 1;
      void api(`/api/control/descriptors/${descriptorId}/catalog/${keyHash}`)
        .then(() => {
          if (cancelled) return;
          setSeed({ ...seed, keyHash });
          clearInterval(timer);
        })
        .catch(() => {
          if (attempts >= 15) clearInterval(timer);
        });
    }, 1_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [isOpen, receipt, seed, setSeed]);

  async function send() {
    const event = parseEventJson(eventJson);
    if (!event) {
      setError("Enter one valid JSON object.");
      eventRef.current?.focus();
      return;
    }
    const currentSeed = firstRun.seed;
    if (!currentSeed) return;
    firstRun.setReceipt(null);
    setPending(true);
    setError(null);
    firstRun.setSeed({ ...currentSeed, eventJson });
    try {
      const receipt = await api<TestEventResult>("/api/control/test-event", {
        method: "POST",
        body: JSON.stringify({
          event,
          requiredSnapshotVersion: currentSeed.requiredSnapshotVersion,
          descriptorId: currentSeed.descriptorId,
          target: currentSeed.metric ? { definitionId: currentSeed.metric.definitionId, metricId: currentSeed.metric.metricId } : null,
        }),
      });
      firstRun.setReceipt(receipt);
      if (receipt.outcome === "report" && receipt.report.accepted > 0) {
        firstRun.offerExample(eventJson);
        void queryClient.invalidateQueries({ queryKey: ["control", "ingest-overview"] });
        void queryClient.invalidateQueries({ queryKey: ["control", "definition-activity"] });
        void queryClient.invalidateQueries({ queryKey: ["control", "catalog-explorer"] });
        void queryClient.invalidateQueries({ queryKey: ["control", "catalog-payload"] });
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not send the test event.");
    } finally {
      setPending(false);
    }
  }
  const boundaries = testEventTrace(firstRun.receipt, seed?.keyHash ?? null);

  const notice = receiptNotice(firstRun.receipt, pending);
  const eventJsonValid = parseEventJson(eventJson) !== null;

  return (
    <Dialog open={firstRun.isOpen} onOpenChange={(open) => { if (!open && !pending) firstRun.closeSender(); }}>
      <DialogContent variant="drawer" initialFocus={eventRef} showCloseButton={!pending}>
        <DialogHeader className="border-b p-4 pr-12">
          <DialogTitle>Send a test event</DialogTitle>
          <DialogDescription>This sends one real event. All matching metrics can record it.</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-4 overflow-auto p-4">
          <div className="grid gap-2">
            <label htmlFor="test-event-json" className="text-sm font-medium">Test event JSON</label>
            <div
              ref={(node) => {
                eventRef.current = node?.querySelector("textarea") ?? null;
              }}
              className="relative min-h-40 w-full rounded-md border border-input bg-control transition-colors hover:border-input-hover hover:bg-control-hover focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/55"
            >
              <CodeEditor
                autoFocus
                disabled={pending}
                value={eventJson}
                onValueChange={next => {
                  setEventJson(next);
                  setError(null);
                  firstRun.setReceipt(null);
                }}
                onBlur={() => {
                  const formatted = formatJson(eventJson);
                  if (formatted && formatted !== eventJson) setEventJson(formatted);
                }}
                highlight={highlightJson}
                padding={{ top: 10, right: 40, bottom: 10, left: 10 }}
                tabSize={2}
                insertSpaces
                textareaId="test-event-json"
                textareaClassName="min-h-40 font-mono text-sm leading-6 outline-none"
                preClassName="font-mono text-sm leading-6"
                style={{
                  minHeight: "10rem",
                  fontFamily: "var(--font-mono)",
                  fontSize: "0.875rem",
                  lineHeight: "1.5rem",
                }}
              />
              <span
                aria-label={eventJsonValid ? "Valid JSON object" : "Invalid JSON object"}
                className={`pointer-events-none absolute top-3 right-3 grid size-5 place-items-center rounded-full border ${
                  eventJsonValid
                    ? "border-status-ok-border bg-status-ok-bg text-status-ok"
                    : "border-status-danger-border bg-status-danger-bg text-status-danger"
                }`}
                role="status"
              >
                {eventJsonValid ? <CheckIcon aria-hidden="true" className="size-3.5" /> : <XIcon aria-hidden="true" className="size-3.5" />}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {seed?.metric ? <>Checking collection for <code className="text-foreground">{seed.metric.name}</code>. Edit the JSON to match its event rules.</> : "Edit the sample or paste one JSON object. Leave out sensitive data."}
            </p>
          </div>
          {error ? <Alert variant="danger" role="alert"><AlertTitle>Could not send test event</AlertTitle><AlertDescription>{error}</AlertDescription></Alert> : null}
          <section aria-busy={pending} aria-label="Test event receipt" className="grid gap-4">
            {notice}
            {receipt?.outcome === "report" && !receipt.report.diagnostics.descriptor_matches && (
              <p className="rounded-md bg-surface-inset p-3 text-sm">BayouDB accepted the event, but no descriptor recognized it. In Descriptors, choose New descriptor and add this event to your examples to build a matching rule.</p>
            )}
            <ol aria-label="Test event status" className="grid divide-y rounded-lg border bg-surface-inset">
              {boundaries.map((boundary, index) => (
                <li className="grid grid-cols-[2rem_minmax(0,1fr)] items-center gap-2 px-4 py-3" key={boundary.label}>
                  <span aria-hidden="true" className={`grid size-6 place-items-center rounded-full border text-xs ${boundary.tone === "ok" ? "border-status-ok-border bg-status-ok-bg text-status-ok" : boundary.tone === "danger" ? "border-status-danger-border bg-status-danger-bg text-status-danger" : boundary.tone === "warn" ? "border-status-warn-border bg-status-warn-bg text-status-warn" : "border-border bg-muted text-muted-foreground"}`}>{index + 1}</span>
                  <span className="grid gap-0.5 sm:grid-cols-[9rem_1fr]"><strong>{boundary.label}</strong><span className="text-sm text-muted-foreground">{boundary.text}</span></span>
                </li>
              ))}
            </ol>
            {firstRun.receipt?.outcome === "report" ? (
              <nav aria-label="Test event result links" className="flex flex-wrap gap-2">
                {seed?.descriptorId ? (
                  <Link className={buttonVariants({ variant: "link", size: "sm" })} href={`/descriptors/${seed.descriptorId}`} onClick={firstRun.closeSender}>Open descriptor</Link>
                ) : null}
                {seed?.metric ? (
                  <Link className={buttonVariants({ variant: "link", size: "sm" })} href={`/metrics?namespace=${seed.metric.namespaceId}&selected=${seed.metric.definitionId}`} onClick={firstRun.closeSender}>Open metric</Link>
                ) : null}
                {seed?.equation ? (
                  <Link className={buttonVariants({ variant: "link", size: "sm" })} href={`/metrics?namespace=${seed.equation.namespaceId}&selected=${seed.equation.definitionId}`} onClick={firstRun.closeSender}>Open equation</Link>
                ) : null}
                {seed?.descriptorId
                  && seed.keyHash
                  && firstRun.receipt.report.diagnostics.target_sample?.outcome === "planned"
                  && firstRun.receipt.report.diagnostics.target_sample.key_hash === seed.keyHash ? (
                    <Link className={buttonVariants({ variant: "link", size: "sm" })} href={`/catalog?scope=descriptor&descriptor=${seed.descriptorId}&key=${encodeURIComponent(seed.keyHash)}`} onClick={firstRun.closeSender}>View retained sample</Link>
                  ) : null}
              </nav>
            ) : null}
          </section>

        </div>
        <DialogFooter className="m-0 rounded-none border-t p-4">
          <Button variant="outline" disabled={pending} onClick={firstRun.closeSender}>Close</Button>
          <Button disabled={pending} onClick={() => void send()}>{pending ? "Sending…" : "Send event"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
