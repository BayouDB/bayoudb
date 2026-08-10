"use client";

import { CheckIcon, XIcon } from "lucide-react";
import CodeEditor from "react-simple-code-editor";
import { useEffect, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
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

function boundaryText(receipt: TestEventResult | null): string[] {
  if (!receipt) return ["Not sent", "Waiting", "Waiting", "Waiting", "Waiting"];
  if (receipt.outcome === "not_ready") return ["Waiting for engine", "Waiting", "Waiting", "Waiting", "Waiting"];
  if (receipt.outcome === "rejected") return ["Rejected", "Not evaluated", "Not evaluated", "Not stored", "Not retained"];
  const diagnostics = receipt.report.diagnostics;
  const target = diagnostics.target;
  const sample = diagnostics.target_sample;
  return [
    `Accepted ${receipt.report.accepted}`,
    diagnostics.descriptor_matches ? `${diagnostics.descriptor_matches} descriptor match${diagnostics.descriptor_matches === 1 ? "" : "es"}` : "No descriptor match",
    target ? target.outcome.replaceAll("_", " ") : `${diagnostics.candidate_evaluations} candidate evaluations`,
    target ? `${target.rows_committed} target rows committed` : `${receipt.report.rows} rows planned`,
    sample ? sample.outcome.replaceAll("_", " ") : diagnostics.planned_sample_count ? "Sample planned" : "Not retained",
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
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not send the test event.");
    } finally {
      setPending(false);
    }
  }
  const boundaries = boundaryText(firstRun.receipt);

  const notice = receiptNotice(firstRun.receipt, pending);
  const eventJsonValid = parseEventJson(eventJson) !== null;

  return (
    <Dialog open={firstRun.isOpen} onOpenChange={(open) => { if (!open) firstRun.closeSender(); }}>
      <DialogContent variant="drawer" initialFocus={eventRef}>
        <DialogHeader className="border-b p-4 pr-12">
          <DialogTitle>Send a test event</DialogTitle>
          <DialogDescription>Send one event once and inspect each collection boundary.</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-4 overflow-auto p-4">
          <div className="grid gap-2">
            <label htmlFor="test-event-json" className="text-sm font-medium">Test event JSON</label>
            <div
              ref={(node) => {
                eventRef.current = node?.querySelector("textarea") ?? null;
              }}
              className="relative min-h-56 w-full rounded-md border border-input bg-control transition-colors hover:border-input-hover hover:bg-control-hover focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/55"
            >
              <CodeEditor
                autoFocus
                disabled={pending}
                value={eventJson}
                onValueChange={setEventJson}
                onBlur={() => {
                  const formatted = formatJson(eventJson);
                  if (formatted && formatted !== eventJson) setEventJson(formatted);
                }}
                highlight={highlightJson}
                padding={{ top: 10, right: 40, bottom: 10, left: 10 }}
                tabSize={2}
                insertSpaces
                textareaId="test-event-json"
                textareaClassName="min-h-56 font-mono text-sm leading-6 outline-none"
                preClassName="font-mono text-sm leading-6"
                style={{
                  minHeight: "14rem",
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
            <p className="text-xs text-muted-foreground">JSON is syntax-highlighted and formatted when you leave the editor.</p>
          </div>
          {error ? <Alert variant="danger" role="alert"><AlertTitle>Could not send test event</AlertTitle><AlertDescription>{error}</AlertDescription></Alert> : null}
          <section aria-busy={pending} aria-label="Test event receipt" className="grid gap-4">
            {notice}
            <ol aria-label="Test event status" className="grid gap-2">
              {["Receipt", "Descriptor match", "Definition/extraction", "Storage", "Retained sample"].map((label, index) => (
                <li className="grid grid-cols-[10rem_minmax(0,1fr)] gap-2 border-b py-2" key={label}><strong>{label}</strong><span>{boundaries[index]}</span></li>
              ))}
            </ol>
          </section>

        </div>
        <DialogFooter className="m-0 rounded-none border-t p-4">
          <Button variant="outline" onClick={firstRun.closeSender}>Close</Button>
          <Button disabled={pending} onClick={() => void send()}>{pending ? "Sending…" : "Send event"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
