"use client";

import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * Console layout primitives.
 *
 * These seven exports have no shadcn equivalent because they encode the
 * console's layout invariants rather than an appearance: `View` +
 * `ViewHeader` + `Toolbar` + exactly one `Surface` is what keeps a view inside
 * its viewport (docs/architecture/control-plane.md § Product visual language). A view that reaches for a
 * bare `<div>` instead is how page-length scroll comes back.
 *
 * Everything with a shadcn counterpart — badges, alerts, fields, empty states,
 * disclosures, segmented controls, spinners, tiles — lives in
 * `@/components/ui/*` and is imported directly.
 */

export type Tone = "ok" | "warn" | "info" | "danger" | "off";

/** The routed shell of a view: header, optional toolbar, one scrolling body. */
export function View({ children, hasToolbar = true }: { children: ReactNode; hasToolbar?: boolean }) {
  return (
    <main className={hasToolbar
      ? "grid min-h-0 min-w-0 grid-cols-1 grid-rows-[auto_auto_minmax(0,1fr)]"
      : "grid min-h-0 min-w-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)]"}
    >{children}</main>
  );
}

export function ViewHeader({
  title,
  caption,
  actions,
}: {
  title: string;
  /** One line. If it needs two, it belongs in a `Collapsible`. */
  caption?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-5 gap-y-3 px-(--gutter) pt-5 pb-4 sm:pt-6">
      <div className="grid min-w-0 gap-1">
        <h1 className="text-[1.55rem] leading-tight font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h1>
        {caption ? <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{caption}</p> : null}
      </div>
      {actions ? <div className="flex min-w-0 flex-wrap items-center gap-2 sm:ml-auto">{actions}</div> : null}
    </header>
  );
}

export function Toolbar({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2.5 px-(--gutter) pb-4 text-xs [&_code]:break-all [&>*]:max-w-full">
      {children}
    </div>
  );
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
    <div
      className={cn(
        "min-h-0 flex-1 overflow-auto overscroll-contain",
        pad && "px-(--gutter) pb-(--gutter)",
        center && "grid place-items-center p-4",
      )}
      aria-label={label}
    >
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
  /** @deprecated All console splits collapse below 901px. */
  collapseBelow?: "console";
}) {
  return (
    <div
      className={cn(
        "grid min-h-0 min-w-0 grid-cols-1 gap-4 bg-background px-(--gutter) pb-(--gutter)",
        weight === "wide-left"
          ? "min-[901px]:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]"
          : weight === "wide-right"
            ? "min-[901px]:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]"
            : "min-[901px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]",
      )}
    >
      {children}
    </div>
  );
}

export function Pane({
  title,
  actions,
  aside,
  children,
  pad = false,
}: {
  title: string;
  actions?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  pad?: boolean;
}) {
  return (
    <section
      className="grid min-w-0 min-h-0 grid-rows-[auto_minmax(0,1fr)] overflow-hidden rounded-lg border bg-card shadow-panel"
      aria-label={title}
    >
      <div className="flex flex-wrap items-center gap-2 border-b bg-card px-4 py-3.5 text-sm font-semibold">
        <span>{title}</span>
        {actions}
        {aside ? <div className="ml-auto flex min-w-0 max-w-full items-center gap-2 [overflow-wrap:anywhere]">{aside}</div> : null}
      </div>
      <div className={cn("min-h-0 overflow-auto", pad && "p-4")}>{children}</div>
    </section>
  );
}

const dotTone: Record<Tone, string> = {
  ok: "bg-status-ok",
  warn: "bg-status-warn",
  info: "bg-status-info",
  danger: "bg-status-danger",
  off: "bg-muted-foreground/50",
};

export function StatusDot({ tone, label }: { tone: Tone; label: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      className={cn("inline-block size-1.5 shrink-0 rounded-full", dotTone[tone])}
    />
  );
}
