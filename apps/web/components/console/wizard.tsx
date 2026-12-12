"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { ArrowLeft, ArrowRight, Check } from "lucide-react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** A bounded decision group; headers share the inspector's surface treatment. */
export function AuthoringPanel({
  title,
  aside,
  children,
  className,
  role = "region",
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  role?: "region" | "complementary";
}) {
  return (
    <Card className={cn("min-w-0 gap-0 py-0", className)} role={role} aria-label={title}>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 rounded-none border-b bg-card px-5 py-4">
        <h3 className="text-[15px] font-semibold">{title}</h3>
        {aside}
      </CardHeader>
      <CardContent className="grid min-w-0 content-start gap-5 p-4 sm:p-5">{children}</CardContent>
    </Card>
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

export type AuthoringSlot = {
  label: string;
  description?: ReactNode;
  aside?: ReactNode;
  content: ReactNode;
};

export type GuidedAuthoringStep = {
  id: string;
  label: string;
  title: string;
  description?: ReactNode;
  content: ReactNode;
  blocked?: ReactNode;
  nextLabel?: string;
  /** A step can route the user back to a missing prerequisite. */
  actions?: ReactNode;
  compact?: boolean;
};

/**
 * One active authoring decision with compact context from prior decisions.
 * Draft state belongs to the caller, so changing stages never loses it even
 * though inactive stages deliberately leave the DOM.
 */
export function GuidedAuthoringWorkspace({
  steps,
  currentStep,
  onStepChange,
  recipe,
  status,
  actions,
  wide = false,
}: {
  wide?: boolean;
  steps: readonly GuidedAuthoringStep[];
  currentStep: number;
  onStepChange: (step: number) => void;
  recipe?: ReactNode;
  status?: ReactNode;
  actions: ReactNode;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const active = steps[currentStep] ?? steps[0];
  const finalStep = currentStep === steps.length - 1;

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
    if (headingRef.current) headingRef.current.closest("section")!.scrollTop = 0;
  }, [currentStep]);

  if (!active) return null;

  return (
    <div className="grid h-full min-h-0 min-w-0 grid-cols-1 grid-rows-[auto_auto_minmax(0,1fr)_auto] overflow-hidden">
      <nav aria-label="Authoring progress" className="border-y bg-card px-3 sm:px-(--gutter)">
        <ol className="flex items-center gap-2 sm:gap-5">
          {steps.map((step, index) => (
            <li key={step.id} className={cn("min-w-0 border-b-2 py-2", index === currentStep ? "border-primary" : "border-transparent")}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="max-w-full gap-2 px-1 disabled:bg-transparent disabled:opacity-75 sm:px-2"
                disabled={index > currentStep}
                aria-label={`${index + 1} ${step.label}`}
                aria-current={index === currentStep ? "step" : undefined}
                onClick={() => onStepChange(index)}
              >
                <span className={cn("grid size-5 shrink-0 place-items-center rounded-full font-mono text-[11px] sm:size-6",
                  index === currentStep ? "bg-primary text-primary-foreground" : index < currentStep && !step.blocked ? "bg-status-ok-bg text-status-ok" : "bg-muted")}>
                  {index < currentStep && !step.blocked ? <Check className="size-3" /> : index + 1}
                </span>
                <span className="truncate">{step.label}</span>
              </Button>
            </li>
          ))}
        </ol>
      </nav>
      <div className="min-w-0 bg-surface-inset">
        {recipe && <div className="flex min-w-0 items-center gap-2 overflow-x-auto border-b px-(--gutter) py-2 text-xs whitespace-nowrap text-muted-foreground">{recipe}</div>}
      </div>
      <section aria-labelledby={`${active.id}-title`} className="min-h-0 min-w-0 overflow-auto">
        <div className={cn("mx-auto grid min-w-0 grid-cols-1 content-start gap-5 px-(--gutter) py-5 sm:py-6", wide ? "max-w-[1600px]" : "max-w-[1260px]")}>
          <header className={active.compact ? "sr-only" : "grid gap-1"}>
            <h2 id={`${active.id}-title`} ref={headingRef} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">
              {active.title}
            </h2>
            {active.description ? <p className="text-muted-foreground max-w-3xl text-sm">{active.description}</p> : null}
          </header>
          {active.content}
        </div>
      </section>
      <footer className="border-t bg-card px-(--gutter) py-3">
        <div className="mx-auto flex max-w-[1200px] flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" className={active.actions ? "max-sm:hidden" : undefined} disabled={currentStep === 0} onClick={() => onStepChange(currentStep - 1)}>
            <ArrowLeft /> Back
          </Button>
          <span className="text-muted-foreground min-w-0 flex-1 text-xs [overflow-wrap:anywhere] max-sm:order-first max-sm:max-h-16 max-sm:basis-full max-sm:overflow-auto" role="status">
            {active.blocked ?? status}
          </span>
          <span className="ml-auto" />
          {active.actions ?? (finalStep ? actions : (
            <Button type="button" size="sm" disabled={Boolean(active.blocked)} onClick={() => onStepChange(currentStep + 1)}>
              {active.nextLabel ?? "Continue"} <ArrowRight />
            </Button>
          ))}
        </div>
      </footer>
    </div>
  );
}

function AuthoringPane({
  slot,
  className,
  bodyId,
  bodyHidden = false,
}: {
  slot: AuthoringSlot;
  className?: string;
  bodyId?: string;
  bodyHidden?: boolean;
}) {
  return (
    <section
      aria-label={slot.label}
      className={cn(
        "grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] bg-card border-b min-[901px]:border-b-0",
        className,
      )}
    >
      <header className="flex min-h-10 items-start gap-2 border-b bg-surface-raised px-3 py-2">
        <span className="grid min-w-0 gap-0.5">
          <strong className="text-xs font-semibold">{slot.label}</strong>
          {slot.description ? <span className="text-muted-foreground text-[11px] leading-4">{slot.description}</span> : null}
        </span>
        {slot.aside ? <span className="ml-auto flex shrink-0 items-center gap-1.5">{slot.aside}</span> : null}
      </header>
      <div
        id={bodyId}
        hidden={bodyHidden}
        className="min-h-0 min-w-0 overflow-visible p-3 min-[1600px]:overflow-auto"
      >
        {slot.content}
      </div>
    </section>
  );
}

/**
 * The shared source → definition → result authoring surface.
 *
 * Every slot is rendered exactly once. CSS changes its grid position at the
 * two console breakpoints; the result disclosure only changes whether the one
 * result body participates in the accessibility tree on narrow screens.
 */
export function AuthoringWorkspace({
  source,
  definition,
  result,
  summary,
  status,
  actions,
  resultOpen: controlledResultOpen,
  onResultOpenChange,
}: {
  source: AuthoringSlot;
  definition: AuthoringSlot;
  result: AuthoringSlot;
  summary: ReactNode;
  status?: ReactNode;
  actions: ReactNode;
  resultOpen?: boolean;
  onResultOpenChange?: (open: boolean) => void;
}) {
  const resultId = useId();
  const [uncontrolledResultOpen, setUncontrolledResultOpen] = useState(false);
  const resultOpen = controlledResultOpen ?? uncontrolledResultOpen;
  const setResultOpen = (open: boolean) => {
    if (controlledResultOpen === undefined) setUncontrolledResultOpen(open);
    onResultOpenChange?.(open);
  };

  return (
    <div className="grid h-full min-h-0 grid-rows-[minmax(0,1fr)_auto] overflow-hidden">
      <div className="grid min-h-0 grid-cols-1 overflow-auto min-[901px]:grid-cols-[minmax(0,3fr)_minmax(18rem,2fr)] min-[901px]:overflow-hidden min-[1600px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(20rem,1fr)]">
        <div className="contents min-[901px]:max-[1599px]:grid min-[901px]:max-[1599px]:min-h-0 min-[901px]:max-[1599px]:grid-rows-[auto_auto] min-[901px]:max-[1599px]:content-start min-[901px]:max-[1599px]:overflow-auto min-[1600px]:contents">
          <AuthoringPane
            slot={source}
            className="min-[901px]:max-[1599px]:border-b min-[1600px]:border-r"
          />
          <AuthoringPane slot={definition} className="min-[1600px]:border-r" />
        </div>
        <section
          aria-label={result.label}
          className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] bg-card"
        >
          <header className="flex min-h-10 items-start gap-2 border-b bg-surface-raised px-3 py-2">
            <span className="grid min-w-0 gap-0.5">
              <strong className="text-xs font-semibold">{result.label}</strong>
              {result.description ? <span className="text-muted-foreground text-[11px] leading-4">{result.description}</span> : null}
            </span>
            {result.aside ? <span className="ml-auto hidden shrink-0 items-center gap-1.5 min-[901px]:flex">{result.aside}</span> : null}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="ml-auto min-[901px]:hidden"
              aria-expanded={resultOpen}
              aria-controls={resultId}
              onClick={() => setResultOpen(!resultOpen)}
            >
              {resultOpen ? "Hide result" : "Show result"}
            </Button>
          </header>
          <div
            id={resultId}
            className={cn(
              "min-h-0 min-w-0 overflow-visible p-3 min-[901px]:overflow-auto",
              !resultOpen && "max-[900px]:hidden",
            )}
          >
            {result.content}
          </div>
        </section>
      </div>
      <footer className="grid gap-2 border-t bg-card px-3 py-2 sm:flex sm:items-center">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {summary}
          {status ? <span className="text-muted-foreground" role="status">{status}</span> : null}
        </div>
        <div className="flex items-center justify-end gap-2">{actions}</div>
      </footer>
    </div>
  );
}
