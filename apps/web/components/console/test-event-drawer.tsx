"use client";

import { useEffect, useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import type { TestEventResult } from "@/lib/ui/first-run";

import { api } from "./api";
import { PayloadView } from "./payload-view";
import { useFirstRun } from "./first-run-provider";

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
    let event: unknown;
    try {
      event = JSON.parse(eventJson);
      if (typeof event !== "object" || event === null || Array.isArray(event)) throw new Error();
    } catch {
      setError("Enter one valid JSON object.");
      eventRef.current?.focus();
      return;
    }
    const currentSeed = firstRun.seed;
    if (!currentSeed) return;
    setPending(true);
    setError(null);
    firstRun.setReceipt(null);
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
  const changingSummary = firstRun.receipt?.outcome === "not_ready"
    ? "The engine has not loaded the latest metric configuration yet. Wait a moment, then send again."
    : boundaries[0];

  return (
    <Dialog open={firstRun.isOpen} onOpenChange={(open) => { if (!open) firstRun.closeSender(); }}>
      <DialogContent variant="drawer" initialFocus={eventRef}>
        <DialogHeader className="border-b p-4 pr-12">
          <DialogTitle>Send a test event</DialogTitle>
          <DialogDescription>Send one event once and inspect each collection boundary.</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-4 overflow-auto p-4">
          <Textarea ref={eventRef} aria-label="Test event JSON" className="min-h-56 font-mono" value={eventJson} onChange={(event) => setEventJson(event.target.value)} />
          {error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}
          <p role="status" aria-live="polite" className="sr-only">{changingSummary}</p>
          <ol aria-label="Test event status" className="grid gap-2">
            {["Receipt", "Descriptor match", "Definition/extraction", "Storage", "Retained sample"].map((label, index) => (
              <li className="grid grid-cols-[10rem_minmax(0,1fr)] gap-2 border-b py-2" key={label}><strong>{label}</strong><span>{boundaries[index]}</span></li>
            ))}
          </ol>
          {firstRun.receipt?.outcome === "rejected" ? <Alert variant="danger" role="alert"><AlertDescription>{firstRun.receipt.message}</AlertDescription></Alert> : null}
          <details>
            <summary className="cursor-pointer text-sm font-medium">Technical event</summary>
            <div className="mt-2 grid gap-2"><PayloadView json={eventJson} label="Current test event" /></div>
          </details>
        </div>
        <DialogFooter className="m-0 rounded-none border-t p-4">
          <Button variant="outline" onClick={firstRun.closeSender}>Close</Button>
          <Button disabled={pending} onClick={() => void send()}>{pending ? "Sending…" : "Send event"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
