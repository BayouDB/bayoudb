"use client";

import type { ReactNode } from "react";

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
    <div className="wizard">
      <nav className="steps" aria-label="Wizard steps">
        {steps.map((step, position) => (
          <span key={step.id} style={{ display: "contents" }}>
            {position > 0 ? (
              <span className="sep" aria-hidden="true">
                ›
              </span>
            ) : null}
            <button
              type="button"
              className={`step${position === index ? " current" : position < index ? " done" : ""}`}
              aria-current={position === index ? "step" : undefined}
              disabled={position > Math.max(index, reachable)}
              onClick={() => onStep(step.id)}
            >
              <span className="ord">{position + 1}</span>
              {step.label}
            </button>
          </span>
        ))}
      </nav>
      <div className="wizard-body">{children}</div>
      <footer className="wizard-foot">
        {back}
        {status ? <span className="status">{status}</span> : null}
        <span className="spacer" />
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
    <div className={`surface wizard-step${full ? " full" : ""}`}>
      {lede ? <p className="step-lede">{lede}</p> : null}
      {children}
    </div>
  );
}
