"use client";

import { useState } from "react";
import { Braces, Check, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { checkoutEvent, checkoutRule } from "@/lib/ui/checkout-example";
import { descriptorExampleMatch } from "@/lib/ui/descriptor-examples";
import { highlightJson } from "./payload-view";

export function MatchingExample() {
  const [completed, setCompleted] = useState(true);
  const event = completed ? checkoutEvent : { ...checkoutEvent, eventName: "checkout.started" };
  const json = JSON.stringify(event, null, 2);
  const matches = descriptorExampleMatch(json, [checkoutRule]).kind === "match";
  return (
    <section aria-label="Matching example" className="grid min-w-0 content-start gap-4 rounded-lg border bg-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><Braces className="size-4 text-ring" />Try a match</h3>
        <span className="text-xs text-muted-foreground">Local example · no writes</span>
      </div>
      <div className="min-w-0 rounded-md border bg-surface-inset">
        <div role="group" aria-label="Example event" className="flex gap-1 border-b p-2">
          {[true, false].map(value => <Button key={String(value)} size="xs" variant={value === completed ? "secondary" : "ghost"} aria-pressed={value === completed} onClick={() => setCompleted(value)}>
            {value ? "Completed" : "Started"}
          </Button>)}
        </div>
        <pre className="overflow-auto p-4 font-mono text-xs leading-relaxed">{highlightJson(json)}</pre>
      </div>
      <p className="text-xs text-muted-foreground">This descriptor requires <code className="text-foreground">eventName</code> to equal <code className="text-foreground">{checkoutEvent.eventName}</code>.</p>
      <div aria-live="polite" className="flex items-start gap-2 text-sm">
        {matches ? <><Check className="size-5 shrink-0 text-status-ok" /><span><strong className="text-status-ok">Matched.</strong> The metric records {event.amount} from <code>amount</code>.</span></> :
          <><X className="size-5 shrink-0 text-status-warn" /><span><strong className="text-status-warn">No match.</strong> The metric skips this event.</span></>}
      </div>
    </section>
  );
}

export function EventGuide(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog {...props}>
      <DialogContent className="max-h-[90dvh] overflow-auto p-6 sm:max-w-xl">
        <DialogTitle>How BayouDB works</DialogTitle>
        <DialogDescription>Send a JSON object for each event. A descriptor tells BayouDB which events belong together. Each metric chooses what to measure from those events.</DialogDescription>
        <MatchingExample />
        <dl className="grid gap-3 text-xs text-muted-foreground">
          <div><dt className="font-semibold text-foreground">Index fields and exact conditions</dt><dd>Index by a field like region to choose specific values per metric. Add an exact condition to require one value for every metric using the descriptor.</dd></div>
          <div><dt className="font-semibold text-foreground">Namespaces and equations</dt><dd>A namespace groups metrics and controls access. Descriptors are shared across namespaces. An equation combines metrics when you query them.</dd></div>
          <div><dt className="font-semibold text-foreground">Collect and verify</dt><dd>Activate the metric, then send a fresh event. Check Activity for stored values. The event catalog shows retained examples and can miss events.</dd></div>
        </dl>
      </DialogContent>
    </Dialog>
  );
}
