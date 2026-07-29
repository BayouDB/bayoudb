"use client";

import type { ReactNode } from "react";

/**
 * Console primitives.
 *
 * Every view is built from these, and the reason is structural rather than
 * aesthetic: `ViewHeader` + `Toolbar` + exactly one `Surface` is what keeps a
 * view inside its viewport (plan.md § Product visual language). A view that
 * reaches for a bare `<div>` instead is how page-length scroll comes back.
 */

export type Tone = "ok" | "warn" | "info" | "danger" | "off";

export function ViewHeader({
  title,
  caption,
  actions,
}: {
  title: string;
  /** One line. If it needs two, it belongs in a `Disclosure`. */
  caption?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="view-header">
      <h1>{title}</h1>
      {caption ? <p className="caption">{caption}</p> : null}
      {actions ? <div className="view-actions">{actions}</div> : null}
    </header>
  );
}

export function Toolbar({ children }: { children: ReactNode }) {
  return <div className="toolbar">{children}</div>;
}

/** The one scrolling region in a view. */
export function Surface({
  children,
  pad = false,
  center = false,
  label,
}: {
  children: ReactNode;
  pad?: boolean;
  center?: boolean;
  label?: string;
}) {
  return (
    <div className={`surface${pad ? " pad" : ""}${center ? " center" : ""}`} aria-label={label}>
      {children}
    </div>
  );
}

export function Split({
  children,
  weight = "even",
}: {
  children: ReactNode;
  weight?: "even" | "wide-left" | "wide-right";
}) {
  return <div className={`split${weight === "even" ? "" : ` ${weight}`}`}>{children}</div>;
}

export function Pane({
  title,
  aside,
  children,
  pad = false,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  pad?: boolean;
}) {
  return (
    <section className="pane" aria-label={title}>
      <div className="pane-head">
        <span>{title}</span>
        {aside ? (
          <>
            <span className="spacer" />
            {aside}
          </>
        ) : null}
      </div>
      <div className={`pane-body${pad ? " pad" : ""}`}>{children}</div>
    </section>
  );
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  optional = false,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string | null;
  optional?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <label className="label" htmlFor={htmlFor}>
        {label}
        {optional ? <span className="optional">optional</span> : null}
      </label>
      {children}
      {error ? <small className="error">{error}</small> : hint ? <small className="hint">{hint}</small> : null}
    </div>
  );
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          disabled={disabled || option.disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Badge({ tone = "off", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function StatusDot({ tone, label }: { tone: Tone; label: string }) {
  return <span className={`dot ${tone}`} role="img" aria-label={label} />;
}

/**
 * Where prose goes.
 *
 * Privacy, retention, and rate disclosures are operationally load-bearing and
 * must stay readable, but they must not occupy a screen an operator has to
 * scroll past to reach a control. Collapsed by default, verbatim inside.
 */
export function Disclosure({
  label,
  tone,
  open = false,
  children,
}: {
  label: string;
  tone?: "warn";
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className={`disclosure${tone ? ` ${tone}` : ""}`} open={open}>
      <summary>{label}</summary>
      <div className="disclosure-body">{children}</div>
    </details>
  );
}

export function Notice({ tone = "info", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <p className={`notice ${tone}`} role="status">
      {children}
    </p>
  );
}

export function EmptyState({
  title,
  detail,
  action,
}: {
  title: string;
  detail?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <h2>{title}</h2>
      {detail ? <p>{detail}</p> : null}
      {action}
    </div>
  );
}

export function Tile({
  label,
  value,
  foot,
  alert = false,
}: {
  label: string;
  value: ReactNode;
  foot?: ReactNode;
  alert?: boolean;
}) {
  return (
    <div className={`tile${alert ? " alert" : ""}`}>
      <span className="tile-label">{label}</span>
      <span className="tile-value">{value}</span>
      {foot ? <span className="tile-foot">{foot}</span> : null}
    </div>
  );
}

export function Spinner({ label }: { label: string }) {
  return (
    <span className="spinner" role="status" aria-label={label}>
      <span className="sr-only">{label}</span>
    </span>
  );
}
