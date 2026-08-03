"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { MAX_DERIVED_DIMENSIONS } from "@/lib/db/metadata-types";
import type { DerivedDraftDimension, DerivedMetricDraft } from "@/lib/derived/draft";
import {
  addDimension,
  alignmentOf,
  answeredDimensions,
  clearDimensionAlignment,
  connectDriverDimension,
  connectInputDimension,
  removeDimension,
  renameDimension,
  rolledUpLabels,
  suggestedSourceLabel,
  type DerivedAuthoringState,
  type DimensionAlignment,
  type SourceCatalog,
} from "@/lib/ui/derived-authoring-model";
import { cn } from "@/lib/utils";

/**
 * Alignment as a canvas, not a wall of buttons.
 *
 * The previous screen asked one question per (input × dimension) pair as a row
 * of buttons, which for the legal maximum — seven non-drivers against
 * thirty-two dimensions — is 224 controls with no visible structure. Here the
 * relation itself is the object: a source label on the left, a dimension socket
 * on the right, one connector between them, and exactly one non-driver's
 * connectors drawn at a time.
 *
 * Every commit goes through the pure transitions in the authoring model. The
 * pointer geometry below decides *which* transition; it never edits the draft.
 */

/** Where a connection starts: one of the input's labels, or the broadcast chip. */
type Origin = { kind: "label"; name: string } | { kind: "broadcast" };

type Interaction =
  | { kind: "idle" }
  | { kind: "selected"; origin: Origin }
  | { kind: "dragging"; origin: Origin; pointerId: number; x: number; y: number }
  | { kind: "overTarget"; origin: Origin; pointerId: number; dimensionId: string };

type Connector = { id: string; from: { x: number; y: number }; to: { x: number; y: number }; broadcast: boolean };

const DRAG_THRESHOLD_PX = 4;
const BROADCAST_KEY = "\u0000broadcast";


function originLabel(origin: Origin): string {
  return origin.kind === "broadcast" ? "Broadcast" : origin.name;
}

// ---------------------------------------------------------------------------
// The canvas
// ---------------------------------------------------------------------------

export function DerivedAlignmentCanvas({
  input,
  sourceLabels,
  dimensions,
  alignments,
  onMatch,
  onBroadcast,
  onClear,
}: {
  input: DerivedMetricDraft["inputs"][number];
  sourceLabels: readonly string[];
  dimensions: readonly DerivedDraftDimension[];
  alignments: ReadonlyMap<string, DimensionAlignment>;
  onMatch: (dimensionId: string, sourceLabelName: string) => void;
  onBroadcast: (dimensionId: string) => void;
  onClear: (dimensionId: string) => void;
}) {
  const [interaction, setInteraction] = useState<Interaction>({ kind: "idle" });
  const [connectors, setConnectors] = useState<readonly Connector[]>([]);
  const [announcement, setAnnouncement] = useState("");

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const originRefs = useRef(new Map<string, HTMLElement>());
  const targetRefs = useRef(new Map<string, HTMLElement>());
  const focusTarget = useRef<string | null>(null);
  const frame = useRef<number | null>(null);

  const answers = useMemo(
    () => dimensions.map((dimension) => ({ dimension, alignment: alignments.get(dimension.id) ?? { kind: "unanswered" as const } })),
    [dimensions, alignments],
  );

  /**
   * Redraw every connector from live geometry.
   *
   * Coalesced into one animation frame: a `ResizeObserver` plus a scroll
   * listener plus a state change can all ask for the same measurement in the
   * same tick, and `getBoundingClientRect` is a layout read.
   */
  const measure = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const origin = canvas.getBoundingClientRect();
      const next: Connector[] = [];
      for (const { dimension, alignment } of answers) {
        if (alignment.kind === "unanswered") continue;
        const from = originRefs.current.get(alignment.kind === "broadcast" ? BROADCAST_KEY : alignment.sourceLabelName);
        const to = targetRefs.current.get(dimension.id);
        // An endpoint that has not been laid out yet has no honest coordinate;
        // hiding that one connector is better than drawing it at (0, 0).
        if (!from || !to) continue;
        const a = from.getBoundingClientRect();
        const b = to.getBoundingClientRect();
        next.push({
          id: dimension.id,
          from: { x: a.right - origin.left + canvas.scrollLeft, y: a.top + a.height / 2 - origin.top + canvas.scrollTop },
          to: { x: b.left - origin.left + canvas.scrollLeft, y: b.top + b.height / 2 - origin.top + canvas.scrollTop },
          broadcast: alignment.kind === "broadcast",
        });
      }
      setConnectors(next);
    });
  }, [answers]);

  useLayoutEffect(() => {
    measure();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    for (const element of originRefs.current.values()) observer.observe(element);
    for (const element of targetRefs.current.values()) observer.observe(element);
    canvas.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      canvas.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [measure]);

  useEffect(() => {
    const target = focusTarget.current;
    if (target === null) return;
    focusTarget.current = null;
    targetRefs.current.get(target)?.focus();
  });

  function commit(origin: Origin, dimensionId: string) {
    const dimension = dimensions.find((candidate) => candidate.id === dimensionId);
    if (!dimension) return;
    if (origin.kind === "broadcast") {
      onBroadcast(dimensionId);
      setAnnouncement(`${input.alias} broadcasts one value across ${dimension.name}.`);
    } else {
      onMatch(dimensionId, origin.name);
      setAnnouncement(`${input.alias} label ${origin.name} matches ${dimension.name}.`);
    }
    focusTarget.current = dimensionId;
    setInteraction({ kind: "idle" });
  }

  function dimensionAt(x: number, y: number): string | null {
    const element = document.elementFromPoint(x, y);
    const socket = element?.closest<HTMLElement>("[data-dimension-id]");
    return socket?.dataset.dimensionId ?? null;
  }

  function onOriginPointerDown(event: React.PointerEvent<HTMLElement>, origin: Origin) {
    if (event.button !== 0) return;
    const element = event.currentTarget;
    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;

    const move = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== event.pointerId) return;
      if (!dragging) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) return;
        dragging = true;
        element.setPointerCapture(event.pointerId);
        setAnnouncement(`Dragging ${originLabel(origin)}.`);
      }
      const dimensionId = dimensionAt(moveEvent.clientX, moveEvent.clientY);
      setInteraction(dimensionId
        ? { kind: "overTarget", origin, pointerId: event.pointerId, dimensionId }
        : { kind: "dragging", origin, pointerId: event.pointerId, x: moveEvent.clientX, y: moveEvent.clientY });
    };
    const finish = (upEvent: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
      if (!dragging) {
        // A press that never moved is a click: select the origin and wait for
        // a target, which is the same path touch and keyboard take.
        setInteraction({ kind: "selected", origin });
        setAnnouncement(`${originLabel(origin)} selected. Choose a result dimension.`);
        return;
      }
      const dimensionId = dimensionAt(upEvent.clientX, upEvent.clientY);
      // Dropping on nothing changes nothing. A drag that lands in empty space
      // is an abandoned gesture, not an instruction.
      if (dimensionId) commit(origin, dimensionId);
      else {
        setInteraction({ kind: "idle" });
        setAnnouncement("Cancelled.");
      }
    };
    const cancel = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
      setInteraction({ kind: "idle" });
      setAnnouncement("Cancelled.");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
  }

  function selectOrigin(origin: Origin) {
    setInteraction({ kind: "selected", origin });
    setAnnouncement(`${originLabel(origin)} selected. Choose a result dimension.`);
  }

  const pending = interaction.kind === "idle" ? null : interaction.origin;
  const overDimensionId = interaction.kind === "overTarget" ? interaction.dimensionId : null;

  return (
    <div
      ref={canvasRef}
      className="relative grid gap-3 overflow-auto rounded-lg border p-3 md:grid-cols-[minmax(8rem,1fr)_minmax(10rem,1.4fr)]"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || interaction.kind === "idle") return;
        event.stopPropagation();
        setInteraction({ kind: "idle" });
        setAnnouncement("Cancelled.");
      }}
    >
      <span aria-live="polite" className="sr-only">{announcement}</span>

      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 size-full overflow-visible"
      >
        {connectors.map((connector) => (
          <path
            key={connector.id}
            d={`M ${connector.from.x} ${connector.from.y} C ${(connector.from.x + connector.to.x) / 2} ${connector.from.y}, ${(connector.from.x + connector.to.x) / 2} ${connector.to.y}, ${connector.to.x} ${connector.to.y}`}
            fill="none"
            stroke={connector.broadcast ? "var(--status-info)" : "var(--status-ok)"}
            strokeDasharray={connector.broadcast ? "4 3" : undefined}
            strokeWidth={1.5}
          />
        ))}
      </svg>

      <div className="relative grid content-start gap-1">
        <FieldTitle className="text-xs">{input.alias} labels</FieldTitle>
        {sourceLabels.map((label) => {
          const usedBy = answers.find(({ alignment }) => alignment.kind === "match" && alignment.sourceLabelName === label);
          const everythingAnswered = answers.every(({ alignment }) => alignment.kind !== "unanswered");
          return (
            <Button
              key={label}
              ref={(element) => {
                if (element) originRefs.current.set(label, element);
                else originRefs.current.delete(label);
              }}
              type="button"
              size="xs"
              variant={pending?.kind === "label" && pending.name === label ? "default" : "outline"}
              aria-pressed={pending?.kind === "label" && pending.name === label}
              className="justify-between font-mono touch-none"
              onPointerDown={(event) => onOriginPointerDown(event, { kind: "label", name: label })}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                selectOrigin({ kind: "label", name: label });
              }}
            >
              {label}
              <span className="text-muted-foreground font-sans text-[10px]">
                {usedBy ? `→ ${usedBy.dimension.name}` : everythingAnswered ? "Rolled up" : ""}
              </span>
            </Button>
          );
        })}
        {sourceLabels.length ? null : <span className="text-muted-foreground text-xs">This input declares no labels.</span>}
        <Button
          ref={(element) => {
            if (element) originRefs.current.set(BROADCAST_KEY, element);
            else originRefs.current.delete(BROADCAST_KEY);
          }}
          type="button"
          size="xs"
          variant={pending?.kind === "broadcast" ? "default" : "outline"}
          aria-pressed={pending?.kind === "broadcast"}
          className="mt-1 touch-none"
          onPointerDown={(event) => onOriginPointerDown(event, { kind: "broadcast" })}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            selectOrigin({ kind: "broadcast" });
          }}
        >
          Broadcast one value
        </Button>
      </div>

      <div className="relative grid content-start gap-1">
        <FieldTitle className="text-xs">Result dimensions</FieldTitle>
        {answers.map(({ dimension, alignment }) => {
          const suggestion = suggestedSourceLabel(dimension.name, sourceLabels);
          return (
            <Button
              key={dimension.id}
              ref={(element) => {
                if (element) targetRefs.current.set(dimension.id, element);
                else targetRefs.current.delete(dimension.id);
              }}
              type="button"
              size="xs"
              data-dimension-id={dimension.id}
              aria-label={`${dimension.name}: ${alignment.kind === "match" ? `matched on ${alignment.sourceLabelName}` : alignment.kind === "broadcast" ? "broadcast" : "unanswered"}`}
              variant={alignment.kind === "unanswered" ? "outline" : "secondary"}
              className={cn(
                "justify-between touch-none",
                overDimensionId === dimension.id && "ring-ring ring-2",
                alignment.kind === "unanswered" && suggestion && "border-dashed",
              )}
              onClick={() => {
                if (!pending) return;
                commit(pending, dimension.id);
              }}
              onKeyDown={(event) => {
                if (event.key === "Delete" || event.key === "Backspace") {
                  if (alignment.kind === "unanswered") return;
                  event.preventDefault();
                  onClear(dimension.id);
                  setAnnouncement(`Cleared ${dimension.name} for ${input.alias}.`);
                  return;
                }
                if ((event.key === "Enter" || event.key === " ") && pending) {
                  event.preventDefault();
                  commit(pending, dimension.id);
                }
              }}
            >
              <span className="font-mono">{dimension.name}</span>
              <span className="text-muted-foreground font-sans text-[10px]">
                {alignment.kind === "match"
                  ? alignment.sourceLabelName
                  : alignment.kind === "broadcast"
                    ? "broadcast"
                    : suggestion ? `suggest ${suggestion}` : "unanswered"}
              </span>
            </Button>
          );
        })}
        {dimensions.length ? null : <span className="text-muted-foreground text-xs">No result dimensions, so nothing to align.</span>}
      </div>

      {/* The connectors are decoration; this list is the relation, and it is
          what a screen reader and a keyboard operator actually use. */}
      <ul className="text-muted-foreground col-span-full grid gap-0.5 text-xs">
        {answers.map(({ dimension, alignment }) => (
          <li key={dimension.id} className="flex items-center gap-2">
            <span>
              {dimension.name}:{" "}
              {alignment.kind === "match"
                ? `matched on ${alignment.sourceLabelName}`
                : alignment.kind === "broadcast"
                  ? "one value for every value of this dimension"
                  : "unanswered"}
            </span>
            {alignment.kind === "unanswered" ? null : (
              <Button
                variant="ghost"
                size="xs"
                type="button"
                onClick={() => {
                  onClear(dimension.id);
                  setAnnouncement(`Cleared ${dimension.name} for ${input.alias}.`);
                }}
              >
                Clear {dimension.name}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

export function DerivedAlignmentStep({
  state,
  catalog,
  activeInputSlot,
  onActiveInputChange,
  onChange,
}: {
  state: DerivedAuthoringState;
  catalog: SourceCatalog;
  activeInputSlot: number | null;
  onActiveInputChange: (slot: number) => void;
  onChange: (state: DerivedAuthoringState) => void;
}) {
  const { draft } = state;
  const driver = draft.inputs.find(({ slot }) => slot === draft.driverSlot);
  const driverLabels = driver
    ? catalog.find((source) => source.sourceMetricVersionId === driver.sourceMetricVersionId)?.labels ?? []
    : [];
  const nonDrivers = draft.inputs.filter(({ slot }) => slot !== draft.driverSlot);
  const active = nonDrivers.find(({ slot }) => slot === activeInputSlot) ?? nonDrivers[0];
  const activeLabels = active
    ? catalog.find((source) => source.sourceMetricVersionId === active.sourceMetricVersionId)?.labels ?? []
    : [];
  const [pendingDriverLabel, setPendingDriverLabel] = useState<string | null>(null);

  const alignments = new Map<string, DimensionAlignment>();
  if (active) {
    for (const dimension of draft.outputDimensions) {
      alignments.set(dimension.id, alignmentOf(draft, active.slot, dimension.id));
    }
  }

  const unconnectedDimensions = draft.outputDimensions.filter((dimension) => dimension.driverSourceLabelName === null);
  const availableDriverLabels = driverLabels.filter(
    (label) => !draft.outputDimensions.some((dimension) => dimension.driverSourceLabelName === label),
  );

  return (
    <div className="grid content-start gap-3">
      <section className="grid gap-2 rounded-lg border p-3">
        <FieldTitle className="text-xs">Result dimensions</FieldTitle>
        <span className="text-muted-foreground text-xs">Select a Primary label to keep it in the result. Unselected labels are rolled up.</span>
        {!driver ? (
          <span className="text-muted-foreground text-xs">Pin an input first.</span>
        ) : driverLabels.length === 0 ? (
          <div className="rounded-md border p-2 text-xs">
            <strong>One series per bucket</strong>
            <p className="text-muted-foreground mt-1">{driver.alias} has no labels.</p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-1">
              {availableDriverLabels.map((label) => (
                <Button
                  key={label}
                  type="button"
                  size="xs"
                  variant={pendingDriverLabel === label ? "default" : "outline"}
                  aria-pressed={pendingDriverLabel === label}
                  className="font-mono"
                  onClick={() => {
                    if (unconnectedDimensions.length) {
                      setPendingDriverLabel(pendingDriverLabel === label ? null : label);
                      return;
                    }
                    if (draft.outputDimensions.length >= MAX_DERIVED_DIMENSIONS) return;
                    onChange(addDimension(state, label, label, () => crypto.randomUUID()));
                  }}
                >
                  {label}
                </Button>
              ))}
              {availableDriverLabels.length
                ? null
                : <span className="text-muted-foreground text-xs">Every {driver.alias} label already supplies a dimension.</span>}
              {pendingDriverLabel ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    onChange(addDimension(state, pendingDriverLabel, pendingDriverLabel, () => crypto.randomUUID()));
                    setPendingDriverLabel(null);
                  }}
                >
                  Add {pendingDriverLabel} as a new dimension
                </Button>
              ) : null}
            </div>
            {draft.outputDimensions.length === 0 ? (
              <div className="rounded-md border p-2 text-xs">
                <strong>One series per bucket</strong>
                <p className="text-muted-foreground mt-1">No dimensions selected. All Primary labels are rolled up.</p>
              </div>
            ) : null}
          </>
        )}

        {draft.outputDimensions.map((dimension) => (
          <div key={dimension.id} className="flex flex-wrap items-center gap-2">
            <Field className="gap-1">
              <FieldLabel htmlFor={`dimension-${dimension.id}`} className="text-xs">Dimension name</FieldLabel>
              <Input
                id={`dimension-${dimension.id}`}
                className="h-7 w-40 font-mono text-xs"
                value={dimension.name}
                onChange={(event) => onChange(renameDimension(state, dimension.id, event.target.value))}
              />
            </Field>
            {dimension.driverSourceLabelName === null ? (
              <span className="flex items-center gap-1">
                <Badge variant="warn">needs a {driver?.alias ?? "driver"} label</Badge>
                {driverLabels.map((label) => (
                  <Button
                    key={label}
                    type="button"
                    size="xs"
                    variant="outline"
                    data-dimension-id={dimension.id}
                    onClick={() => onChange(connectDriverDimension(state, dimension.id, label))}
                  >
                    Use {label} for {dimension.name}
                  </Button>
                ))}
              </span>
            ) : (
              <span className="text-muted-foreground text-xs">
                from {driver?.alias} label <code className="font-mono">{dimension.driverSourceLabelName}</code>
              </span>
            )}
            <Button variant="outline" size="xs" type="button" onClick={() => onChange(removeDimension(state, dimension.id))}>
              Remove dimension {dimension.name}
            </Button>
          </div>
        ))}
      </section>

      {nonDrivers.length && draft.outputDimensions.length ? (
        <section className="grid gap-2">
          {/* Only the active input's connectors are drawn. Seven inputs across
              thirty-two dimensions is legal, and rendering all of it at once
              would be a diagram nobody can read. */}
          <div role="tablist" aria-label="Inputs to align" className="flex gap-1 overflow-x-auto">
            {nonDrivers.map((input) => {
              const answered = answeredDimensions(draft, input.slot);
              return (
                <Button
                  key={input.slot}
                  role="tab"
                  type="button"
                  size="xs"
                  aria-selected={input.slot === active?.slot}
                  variant={input.slot === active?.slot ? "default" : "outline"}
                  className="shrink-0"
                  onClick={() => onActiveInputChange(input.slot)}
                >
                  {input.alias} · {answered}/{draft.outputDimensions.length}
                </Button>
              );
            })}
          </div>

          {active ? (
            <DerivedAlignmentCanvas
              input={active}
              sourceLabels={activeLabels}
              dimensions={draft.outputDimensions}
              alignments={alignments}
              onMatch={(dimensionId, sourceLabelName) =>
                onChange(connectInputDimension(state, active.slot, dimensionId, { kind: "match", sourceLabelName }))}
              onBroadcast={(dimensionId) =>
                onChange(connectInputDimension(state, active.slot, dimensionId, { kind: "broadcast" }))}
              onClear={(dimensionId) => onChange(clearDimensionAlignment(state, active.slot, dimensionId))}
            />
          ) : null}
        </section>
      ) : null}

      <section className="grid gap-2 rounded-lg border p-3">
        <FieldTitle className="text-xs">Rolled up labels</FieldTitle>
        {draft.inputs.map((input) => {
          const labels = catalog.find((source) => source.sourceMetricVersionId === input.sourceMetricVersionId)?.labels ?? [];
          const rolled = rolledUpLabels(draft, input.slot, labels);
          return (
            <div key={input.slot} className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="font-mono">{input.alias}</span>
              {rolled.length ? rolled.map((label) => <Badge key={label} variant="off">{label}</Badge>) : <span className="text-muted-foreground">None</span>}
            </div>
          );
        })}
      </section>
    </div>
  );
}
