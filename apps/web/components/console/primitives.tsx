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

/** The routed shell of a view: header row, toolbar row, one scrolling body. */
export function View({ children }: { children: ReactNode }) {
  return (
    <main className="grid min-h-0 grid-rows-[auto_auto_minmax(0,1fr)]">{children}</main>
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
    <header className="flex shrink-0 items-baseline gap-3 border-b px-4 py-3">
      <h1 className="text-sm font-semibold whitespace-nowrap">{title}</h1>
      {caption ? <p className="text-muted-foreground text-xs">{caption}</p> : null}
      {actions ? <div className="ml-auto flex items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export function Toolbar({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5 text-xs">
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
        pad && "p-4",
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
  collapseBelow,
}: {
  children: ReactNode;
  weight?: "even" | "wide-left" | "wide-right";
  collapseBelow?: "console";
}) {
  return (
    <div
      className={cn(
        "grid min-h-0 [&>*+*]:border-l",
        collapseBelow === "console" && "max-[900px]:grid-cols-1 max-[900px]:[&>*+*]:border-l-0 max-[900px]:[&>*+*]:border-t",
        collapseBelow !== "console" && (
          weight === "wide-left"
            ? "grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]"
            : weight === "wide-right"
              ? "grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]"
              : "grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
        ),
        collapseBelow === "console" && (
          weight === "wide-left"
            ? "min-[901px]:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]"
            : weight === "wide-right"
              ? "min-[901px]:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]"
              : "min-[901px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
        ),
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
      className="grid min-w-0 min-h-0 grid-rows-[auto_minmax(0,1fr)]"
      aria-label={title}
    >
      <div className="text-muted-foreground flex items-center gap-2 border-b px-3 py-1.5 text-xs font-medium">
        <span>{title}</span>
        {actions}
        {aside ? <div className="ml-auto flex items-center gap-2">{aside}</div> : null}
      </div>
      <div className={cn("min-h-0 overflow-auto", pad && "p-3.5")}>{children}</div>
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
