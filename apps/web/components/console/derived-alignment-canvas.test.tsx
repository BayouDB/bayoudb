import { afterEach, beforeEach, describe, expect, mock, test, type Mock } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";

import { DerivedAlignmentCanvas, DerivedAlignmentStep } from "@/components/console/derived-alignment-canvas";
import type { DerivedDraftDimension, DerivedDraftInput, DerivedMetricDraft } from "@/lib/derived/draft";
import {
  stateFromDraft,
  type DerivedAuthoringState,
  type DerivedSourceVersion,
  type DimensionAlignment,
} from "@/lib/ui/derived-authoring-model";

afterEach(cleanup);

// ---------------------------------------------------------------------------
// Geometry happy-dom does not have
// ---------------------------------------------------------------------------

/**
 * The canvas is a geometry component in a renderer with no layout: rects are
 * zero, there is no compositor to run a frame, and nothing resolves a point to
 * an element. Only the drop resolution is behaviour under test, so it is the
 * only piece given a real answer — `dropTarget` is what the pointer is over.
 */
let dropTarget: Element | null = null;
let restore: Array<() => void> = [];

function stub<T extends object, K extends keyof T>(host: T, key: K, value: T[K]) {
  const had = Object.hasOwn(host, key);
  const previous = host[key];
  host[key] = value;
  restore.push(() => {
    if (had) host[key] = previous;
    else delete host[key];
  });
}

beforeEach(() => {
  dropTarget = null;
  restore = [];
  const globals = globalThis as Record<string, unknown>;
  if (!globals.ResizeObserver) {
    stub(globals, "ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  }
  if (!globals.requestAnimationFrame) {
    stub(globals, "requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(0), 0) as unknown as number);
    stub(globals, "cancelAnimationFrame", (handle: number) => clearTimeout(handle));
  }
  stub(document, "elementFromPoint", () => dropTarget);
  // Pointer capture is a no-op here; the component only uses it to keep the
  // gesture attached to the chip, which has no observable effect without layout.
  stub(HTMLElement.prototype, "setPointerCapture", function () {});
  stub(HTMLElement.prototype, "releasePointerCapture", function () {});
  stub(HTMLElement.prototype, "hasPointerCapture", function () {
    return false;
  });
});

afterEach(() => {
  for (const undo of restore.reverse()) undo();
  restore = [];
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeInput(slot: number, alias: string, overrides: Partial<DerivedDraftInput> = {}): DerivedDraftInput {
  return {
    slot,
    alias,
    sourceDefinitionId: `def-${alias}`,
    sourceMetricVersionId: `mv-${alias}`,
    aggregation: "sum",
    percentileLevel: null,
    aggregationConfirmed: true,
    filters: [],
    labelMappings: [],
    confirmedBroadcastDimensionIds: [],
    missingPolicy: "omit",
    ...overrides,
  };
}

function makeSource(alias: string, labels: string[]): DerivedSourceVersion {
  return {
    namespaceId: "00000000-0000-4000-8000-000000000001",
    definitionId: `def-${alias}`,
    definitionName: alias,
    sourceMetricVersionId: `mv-${alias}`,
    version: 1,
    valueType: "numeric",
    granularitySeconds: 30,
    labels,
    isCurrent: true,
  };
}

function makeDimension(id: string, name: string, driverSourceLabelName: string | null = name): DerivedDraftDimension {
  return { id, name, driverSourceLabelName, driverMappingConfirmed: driverSourceLabelName !== null };
}

function makeDraft(overrides: Partial<DerivedMetricDraft> = {}): DerivedMetricDraft {
  return {
    namespaceId: "00000000-0000-4000-8000-000000000001",
    name: "",
    description: null,
    enabled: true,
    outputUnit: null,
    inputs: [makeInput(0, "a"), makeInput(1, "b")],
    driverSlot: 0,
    outputDimensions: [makeDimension("dim-region", "region")],
    formulaAst: { kind: "constant", value: 0 },
    ...overrides,
  };
}

type Spies = {
  onMatch: Mock<(dimensionId: string, sourceLabelName: string) => void>;
  onBroadcast: Mock<(dimensionId: string) => void>;
  onClear: Mock<(dimensionId: string) => void>;
};

function renderCanvas(options: {
  sourceLabels?: string[];
  dimensions?: DerivedDraftDimension[];
  alignments?: Array<[string, DimensionAlignment]>;
} = {}): Spies {
  const spies: Spies = {
    onMatch: mock((_dimensionId: string, _sourceLabelName: string) => {}),
    onBroadcast: mock((_dimensionId: string) => {}),
    onClear: mock((_dimensionId: string) => {}),
  };
  render(
    <DerivedAlignmentCanvas
      input={makeInput(1, "b")}
      sourceLabels={options.sourceLabels ?? ["region", "tier"]}
      dimensions={options.dimensions ?? [makeDimension("dim-region", "region")]}
      alignments={new Map(options.alignments ?? [])}
      onMatch={spies.onMatch}
      onBroadcast={spies.onBroadcast}
      onClear={spies.onClear}
    />,
  );
  return spies;
}

function untouched(spies: Spies) {
  expect(spies.onMatch).not.toHaveBeenCalled();
  expect(spies.onBroadcast).not.toHaveBeenCalled();
  expect(spies.onClear).not.toHaveBeenCalled();
}

function liveRegionText(): string {
  const region = document.querySelector('[aria-live="polite"]');
  if (!region) throw new Error("the canvas must own a polite live region");
  return region.textContent ?? "";
}

/**
 * A source chip, not the dimension socket of the same name.
 *
 * Both are buttons whose accessible name starts with the label — an exact-name
 * dimension is the interesting case, so the two must be told apart by role
 * state rather than by text. Only an origin carries `aria-pressed`.
 */
function chip(name: string): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(`^${name}\\b`), pressed: false });
}

/** Drag `from` onto `over` (or into empty space when `over` is null). */
function drag(from: HTMLElement, over: HTMLElement | null, finish: "up" | "cancel" = "up") {
  fireEvent.pointerDown(from, { pointerId: 7, button: 0, isPrimary: true, clientX: 10, clientY: 10 });
  dropTarget = over;
  fireEvent.pointerMove(window, { pointerId: 7, clientX: 60, clientY: 40 });
  if (finish === "cancel") fireEvent.pointerCancel(window, { pointerId: 7, clientX: 60, clientY: 40 });
  else fireEvent.pointerUp(window, { pointerId: 7, clientX: 60, clientY: 40 });
}

// ---------------------------------------------------------------------------
// The canvas
// ---------------------------------------------------------------------------

describe("DerivedAlignmentCanvas", () => {
  test("selecting a label and then a dimension connects them exactly once", async () => {
    const user = userEvent.setup();
    const spies = renderCanvas();

    await user.click(chip("region"));
    await user.click(screen.getByRole("button", { name: "region: unanswered" }));

    expect(spies.onMatch).toHaveBeenCalledTimes(1);
    expect(spies.onMatch.mock.calls[0]).toEqual(["dim-region", "region"]);
    expect(spies.onBroadcast).not.toHaveBeenCalled();
  });

  test("the keyboard takes the same select-then-target path as the pointer", async () => {
    const user = userEvent.setup();
    const spies = renderCanvas();

    chip("region").focus();
    await user.keyboard("{Enter}");
    screen.getByRole("button", { name: "region: unanswered" }).focus();
    await user.keyboard("{Enter}");

    expect(spies.onMatch).toHaveBeenCalledTimes(1);
    expect(spies.onMatch.mock.calls[0]).toEqual(["dim-region", "region"]);
  });

  test("dragging a label onto a dimension socket connects it once", () => {
    const spies = renderCanvas();

    drag(chip("region"), screen.getByRole("button", { name: "region: unanswered" }));

    expect(spies.onMatch).toHaveBeenCalledTimes(1);
    expect(spies.onMatch.mock.calls[0]).toEqual(["dim-region", "region"]);
  });

  test("a drop in empty space is an abandoned gesture, not an instruction", () => {
    const spies = renderCanvas();

    drag(chip("region"), null);

    untouched(spies);
    expect(liveRegionText()).toMatch(/cancelled/i);
  });

  test("a cancelled pointer commits nothing even over a valid socket", () => {
    const spies = renderCanvas();

    drag(chip("region"), screen.getByRole("button", { name: "region: unanswered" }), "cancel");

    untouched(spies);
    // The gesture really started — otherwise "commits nothing" would be vacuous.
    expect(liveRegionText()).toMatch(/cancelled/i);
  });

  test("Escape drops the selected origin so the next socket click commits nothing", async () => {
    const user = userEvent.setup();
    const spies = renderCanvas();

    await user.click(chip("region"));
    expect(liveRegionText()).toMatch(/region selected/i);
    await user.keyboard("{Escape}");
    expect(liveRegionText()).toMatch(/cancelled/i);

    await user.click(screen.getByRole("button", { name: "region: unanswered" }));
    untouched(spies);
  });

  test("the broadcast chip answers a dimension by broadcast", async () => {
    const user = userEvent.setup();
    const spies = renderCanvas();

    await user.click(screen.getByRole("button", { name: "Broadcast one value" }));
    await user.click(screen.getByRole("button", { name: "region: unanswered" }));

    expect(spies.onBroadcast).toHaveBeenCalledTimes(1);
    expect(spies.onBroadcast.mock.calls[0]).toEqual(["dim-region"]);
    expect(spies.onMatch).not.toHaveBeenCalled();
  });

  test("Delete on a connected socket withdraws that connection", async () => {
    const user = userEvent.setup();
    const spies = renderCanvas({ alignments: [["dim-region", { kind: "match", sourceLabelName: "region" }]] });

    screen.getByRole("button", { name: "region: matched on region" }).focus();
    await user.keyboard("{Delete}");

    expect(spies.onClear).toHaveBeenCalledTimes(1);
    expect(spies.onClear.mock.calls[0]).toEqual(["dim-region"]);
  });

  test("Delete on an unanswered socket has nothing to withdraw", async () => {
    const user = userEvent.setup();
    const spies = renderCanvas();

    screen.getByRole("button", { name: "region: unanswered" }).focus();
    await user.keyboard("{Delete}");

    untouched(spies);
  });

  test("the polite live region narrates select, connect, clear and cancel", async () => {
    const user = userEvent.setup();
    renderCanvas({ alignments: [["dim-tier", { kind: "broadcast" }]], dimensions: [makeDimension("dim-tier", "tier")] });

    expect(liveRegionText()).toBe("");

    await user.click(chip("region"));
    const selected = liveRegionText();
    expect(selected).toMatch(/region selected/i);

    await user.click(screen.getByRole("button", { name: "tier: broadcast" }));
    const connected = liveRegionText();
    expect(connected).not.toBe(selected);
    expect(connected).toMatch(/matches tier/i);

    await user.click(screen.getByRole("button", { name: "Clear tier" }));
    const cleared = liveRegionText();
    expect(cleared).not.toBe(connected);
    expect(cleared).toMatch(/cleared tier/i);

    await user.click(chip("region"));
    await user.keyboard("{Escape}");
    expect(liveRegionText()).toMatch(/cancelled/i);
  });

  test("the relation list states every dimension's answer and offers Clear only when answered", () => {
    renderCanvas({
      dimensions: [makeDimension("dim-region", "region"), makeDimension("dim-tier", "tier"), makeDimension("dim-zone", "zone")],
      alignments: [
        ["dim-region", { kind: "match", sourceLabelName: "region" }],
        ["dim-tier", { kind: "broadcast" }],
      ],
    });

    expect(screen.getByText("region: matched on region")).toBeTruthy();
    expect(screen.getByText("tier: one value for every value of this dimension")).toBeTruthy();
    expect(screen.getByText("zone: unanswered")).toBeTruthy();

    expect(screen.getByRole("button", { name: "Clear region" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clear tier" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear zone" })).toBeNull();
  });

  test("an exact-name candidate is a suggestion, not an answer", () => {
    const spies = renderCanvas({ sourceLabels: ["region"], dimensions: [makeDimension("dim-region", "region")] });

    // The name matches exactly, so the socket advertises the candidate — but a
    // suggestion the operator never activated must not become a connection.
    expect(screen.getByText("suggest region")).toBeTruthy();
    expect(screen.getByText("region: unanswered")).toBeTruthy();
    untouched(spies);
  });
});

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

function renderStep(draft: DerivedMetricDraft, catalog: DerivedSourceVersion[]) {
  const captured: { current: DerivedAuthoringState } = { current: stateFromDraft(draft) };

  function Harness() {
    const [state, setState] = useState(captured.current);
    const [slot, setSlot] = useState<number | null>(null);
    captured.current = state;
    return (
      <DerivedAlignmentStep
        state={state}
        catalog={catalog}
        activeInputSlot={slot}
        onActiveInputChange={setSlot}
        onChange={setState}
      />
    );
  }

  render(<Harness />);
  return captured;
}

describe("DerivedAlignmentStep", () => {
  test("a driver with no labels states the one-series-per-bucket outcome", () => {
    renderStep(
      makeDraft({ inputs: [makeInput(0, "a")], outputDimensions: [] }),
      [makeSource("a", [])],
    );

    expect(screen.getByText(/a has no labels/i)).toBeTruthy();
    expect(screen.getAllByText("One series per bucket")).toHaveLength(1);
  });

  test("a labelled driver with no dimensions states that every label is rolled up", () => {
    renderStep(
      makeDraft({ inputs: [makeInput(0, "a")], outputDimensions: [] }),
      [makeSource("a", ["region"])],
    );

    expect(screen.getByText(/No dimensions selected/i)).toBeTruthy();
    expect(screen.getAllByText("region")).toHaveLength(2);
  });

  test("the non-driver tablist names each input by its answered count and switches the canvas", async () => {
    const user = userEvent.setup();
    renderStep(
      makeDraft({
        inputs: [makeInput(0, "a"), makeInput(1, "b"), makeInput(2, "c")],
        outputDimensions: [makeDimension("dim-region", "region")],
      }),
      [makeSource("a", ["region"]), makeSource("b", ["region"]), makeSource("c", ["zone"])],
    );

    expect(screen.getByRole("tablist", { name: "Inputs to align" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "b · 0/1" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "c · 0/1" })).toBeTruthy();
    // The first non-driver edits by default; only its connectors are live.
    expect(screen.getByText("b labels")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "c · 0/1" }));

    expect(screen.getByText("c labels")).toBeTruthy();
    expect(screen.queryByText("b labels")).toBeNull();
    expect(screen.getByRole("button", { name: /^zone\b/ })).toBeTruthy();
  });

  test("a tab's answered count follows the connection the canvas commits", async () => {
    const user = userEvent.setup();
    const captured = renderStep(
      makeDraft({
        inputs: [makeInput(0, "a"), makeInput(1, "b")],
        outputDimensions: [makeDimension("dim-region", "region")],
      }),
      [makeSource("a", ["region"]), makeSource("b", ["region"])],
    );

    await user.click(chip("region"));
    await user.click(screen.getByRole("button", { name: "region: unanswered" }));

    expect(screen.getByRole("tab", { name: "b · 1/1" })).toBeTruthy();
    expect(captured.current.draft.inputs[1]?.labelMappings).toEqual([
      { outputDimensionId: "dim-region", sourceLabelName: "region" },
    ]);
  });

  test("connecting a driver label confirms the dimension without any checkbox", async () => {
    const user = userEvent.setup();
    const captured = renderStep(
      makeDraft({ inputs: [makeInput(0, "a"), makeInput(1, "b")], outputDimensions: [] }),
      [makeSource("a", ["region"]), makeSource("b", ["region"])],
    );

    await user.click(screen.getByRole("button", { name: "region" }));

    const dimension = captured.current.draft.outputDimensions[0];
    expect(dimension?.driverSourceLabelName).toBe("region");
    // Choosing the label *is* the confirmation; a second question would be the
    // same question twice.
    expect(dimension?.driverMappingConfirmed).toBe(true);
    expect(screen.queryByRole("checkbox", { name: /confirm/i })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  test("a preserved dimension with no driver label exposes a socket that repairs it", async () => {
    const user = userEvent.setup();
    const captured = renderStep(
      makeDraft({
        inputs: [makeInput(0, "a"), makeInput(1, "b")],
        outputDimensions: [makeDimension("dim-region", "region", null)],
      }),
      [makeSource("a", ["region"]), makeSource("b", ["region"])],
    );

    expect(screen.getByText(/needs a a label/i)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Use region for region" }));

    const dimension = captured.current.draft.outputDimensions[0];
    expect(dimension?.driverSourceLabelName).toBe("region");
    expect(dimension?.driverMappingConfirmed).toBe(true);
  });
});
