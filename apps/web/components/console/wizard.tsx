"use client";

import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type WizardStep = {
  id: string;
  label: string;
  /** Why this step cannot be left yet. `null` means it can. */
  blocked: string | null;
};

/**
 * Wizard chrome: a step rail, one scroll-contained body, and a fixed footer.
 *
 * The step rail is navigable — a completed step is a button, not a breadcrumb,
 * so an operator who realises at review time that they picked the wrong event
 * goes back in one click instead of restarting. A step ahead of the furthest
 * satisfied one is disabled rather than hidden, because seeing what is left is
 * most of what makes a wizard tolerable.
 */
export function Wizard({
  steps,
  current,
  onStep,
  children,
  status,
  back,
  next,
  commit,
}: {
  steps: readonly WizardStep[];
  current: string;
  onStep: (id: string) => void;
  children: ReactNode;
  /** Left-aligned footer text: the blocking reason, or what will happen on commit. */
  status?: ReactNode;
  back?: ReactNode;
  next?: ReactNode;
  commit?: ReactNode;
}) {
  const index = Math.max(
    0,
    steps.findIndex((step) => step.id === current),
  );
  // A step is reachable when every step before it is unblocked. The first
  // blocked step is therefore the furthest an operator can jump to.
  const firstBlocked = steps.findIndex((step) => step.blocked !== null);
  const reachable = firstBlocked === -1 ? steps.length - 1 : firstBlocked;

  return (
    <div className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden">
      <nav
        className="flex h-9 items-center gap-0.5 overflow-x-auto border-b px-4"
        aria-label="Wizard steps"
      >
        {steps.map((step, position) => (
          <span key={step.id} className="contents">
            {position > 0 ? (
              <span className="text-border font-mono" aria-hidden="true">
                ›
              </span>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn(
                "text-muted-foreground h-6 gap-1.5 px-2 text-xs",
                position < index && "text-foreground/75",
                position === index && "bg-muted text-foreground shadow-[inset_0_-2px_0_var(--primary)]",
              )}
              data-current={position === index || undefined}
              aria-current={position === index ? "step" : undefined}
              disabled={position > Math.max(index, reachable)}
              onClick={() => onStep(step.id)}
            >
              <span className="font-mono text-[10px] opacity-75" aria-hidden="true">
                {position + 1}
              </span>
              {step.label}
            </Button>
          </span>
        ))}
      </nav>
      <div className="min-h-0 overflow-hidden">{children}</div>
      <footer className="flex items-center gap-2 border-t px-4 py-2">
        {back}
        {status ? <span className="text-muted-foreground text-xs">{status}</span> : null}
        <span className="ml-auto" />
        {next}
        {commit}
      </footer>
    </div>
  );
}

export function WizardStepBody({
  lede,
  children,
  full = false,
}: {
  /** One sentence. Anything longer is a `Disclosure`. */
  lede?: ReactNode;
  children: ReactNode;
  full?: boolean;
}) {
  return (
    <div
      className={cn(
        "grid max-h-full max-w-3xl content-start gap-3.5 overflow-auto p-4",
        full && "max-w-none",
      )}
    >
      {lede ? <p className="text-muted-foreground max-w-[60ch] text-xs">{lede}</p> : null}
      {children}
    </div>
  );
}
