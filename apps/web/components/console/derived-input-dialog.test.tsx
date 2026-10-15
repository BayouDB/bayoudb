import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import { useState } from "react";

import type { Definition } from "@/components/console/api";
import { DerivedInputDialog, DerivedInputsStep } from "@/components/console/derived-input-dialog";
import {
  addConfiguredInput,
  addDimension,
  blankDerivedState,
  connectInputDimension,
  inputEditorValue,
  setFormulaText,
  sourceVersionsFromDefinitions,
  type DerivedAuthoringState,
  type DerivedInputEditorValue,
  type DerivedSourceVersion,
} from "@/lib/ui/derived-authoring-model";

afterEach(cleanup);

function metric(overrides: Partial<Definition> & Pick<Definition, "id" | "name" | "metricId" | "version">): Definition {
  return {
    namespaceId: "00000000-0000-4000-8000-000000000001",
    namespaceName: "default",
    description: null,
    enabled: true,
    revision: 1,
    valueExpression: "value",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 30,
    rowSource: { kind: "event" },
    labels: [{ name: "region", path: "context.region", source: "event" }],
    timestampSource: "wall_clock",
    timestampPath: null,
    timestampEncoding: null,
    timestampFailurePolicy: null,
    descriptors: [],
    schedulingStatus: "scheduled",
    ...overrides,
  };
}

const definitions: Definition[] = [
  metric({ id: "def-errors", name: "Checkout errors", metricId: "ver-errors-1", version: 1 }),
  metric({ id: "def-successes", name: "Checkout successes", metricId: "ver-successes-1", version: 1 }),
  metric({ id: "def-plan", name: "Plan tier", metricId: "ver-plan-1", version: 1, valueType: "string" }),
  metric({ id: "def-latency", name: "Latency", metricId: "ver-latency-1", version: 1 }),
  metric({ id: "def-latency", name: "Latency", metricId: "ver-latency-2", version: 2 }),
];

const sources = sourceVersionsFromDefinitions(definitions);

function sourceNamed(name: string, version: number): DerivedSourceVersion {
  const found = sources.find((source) => source.definitionName === name && source.version === version);
  if (!found) throw new Error(`no fixture source ${name} v${version}`);
  return found;
}

/** The dialog under test with every prop defaulted to the ordinary add case. */
function Harness(overrides: Partial<Parameters<typeof DerivedInputDialog>[0]> = {}) {
  return (
    <DerivedInputDialog
      open
      mode="add"
      value={null}
      isDriver={false}
      catalog={sources}
      catalogStatus="ready"
      usedAliases={[]}
      valueDiscoveryRange={{ fromLocal: "2026-08-03T00:00", toLocal: "2026-08-03T01:00" }}
      totalFilterCount={0}
      onOpenChange={() => {}}
      onRetryCatalog={() => {}}
      onConfirm={() => {}}
      {...overrides}
    />
  );
}

/** Pick a metric version by typing enough of its label to isolate it. */
async function pickSource(user: UserEvent, needle: string, optionName: RegExp) {
  await user.type(screen.getByRole("combobox", { name: "Metric version" }), needle);
  await user.click(await screen.findByRole("option", { name: optionName }));
}

function saveButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Add input" }) as HTMLButtonElement;
}

// ---------------------------------------------------------------------------
// DerivedInputDialog
// ---------------------------------------------------------------------------

test("cancelling the dialog mutates nothing the caller can observe", async () => {
  const user = userEvent.setup();
  const confirmed = mock(() => {});
  const openChanges: boolean[] = [];
  render(<Harness onConfirm={confirmed} onOpenChange={(open) => openChanges.push(open)} />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  const alias = screen.getByLabelText("Name in the formula");
  await user.clear(alias);
  await user.type(alias, "abandoned_edit");
  await user.click(screen.getByRole("button", { name: "Cancel" }));

  // Cancel is the whole point of the transaction: a half-configured input never
  // reaches the draft.
  expect(confirmed).not.toHaveBeenCalled();
  expect(openChanges).toEqual([false]);
});

test("saving hands back the whole configured input at once", async () => {
  const user = userEvent.setup();
  const values: DerivedInputEditorValue[] = [];
  render(<Harness onConfirm={(value) => values.push(value)} />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  const alias = screen.getByLabelText("Name in the formula");
  await user.clear(alias);
  await user.type(alias, "errors");
  await user.click(screen.getByLabelText("Aggregate"));
  await user.click(await screen.findByRole("option", { name: "Average" }));
  await user.click(saveButton());

  expect(values).toHaveLength(1);
  expect(values[0]).toEqual({
    alias: "errors",
    source: sourceNamed("Checkout errors", 1),
    aggregation: "avg",
    percentileLevel: null,
    filters: [],
    missingPolicy: "omit",
  });
});

test("the option list offers the current version first and names historical ones", async () => {
  const user = userEvent.setup();
  render(<Harness />);

  await user.type(screen.getByRole("combobox", { name: "Metric version" }), "Latency");
  const options = await screen.findAllByRole("option");
  expect(options.map((option) => option.textContent)).toEqual([
    expect.stringContaining("Latencyv2current"),
    expect.stringContaining("Latencyv1historical"),
  ]);

  // Choosing the offered current version pins v2, not the older row.
  await user.click(options[0]!);
  expect(screen.getByRole("combobox", { name: "Metric version" })).toHaveProperty(
    "value",
    "Latency v2 (current) · numeric · 30s · region",
  );
});

test("a string source offers only the one aggregate its value type supports", async () => {
  const user = userEvent.setup();
  render(<Harness />);

  await pickSource(user, "Plan tier", /Plan tier/);
  await user.click(screen.getByLabelText("Aggregate"));
  expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["Distinct values"]);
});

test("a numeric source offers the arithmetic aggregates and never distinct values", async () => {
  const user = userEvent.setup();
  render(<Harness />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  await user.click(screen.getByLabelText("Aggregate"));
  expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
    "Count",
    "Minimum",
    "Maximum",
    "Sum",
    "Average",
    "First",
    "Last",
    "Variance",
    "Standard deviation",
    "Percentile",
  ]);
});

test("the percentile level appears with the percentile aggregate and is bounded", async () => {
  const user = userEvent.setup();
  render(<Harness />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  expect(screen.queryByLabelText("Percentile level")).toBeNull();

  await user.click(screen.getByLabelText("Aggregate"));
  await user.click(await screen.findByRole("option", { name: "Percentile" }));
  const level = screen.getByLabelText("Percentile level");
  expect(saveButton().disabled).toBeFalse();

  // A level outside (0,1) is not a percentile at all, so the block is stated
  // rather than left for the server to discover.
  await user.clear(level);
  await user.type(level, "1.5");
  expect(screen.getByText("Give one number strictly between 0 and 1, such as 0.99.")).toBeTruthy();
  expect(saveButton().disabled).toBeTrue();
});

test("a colliding alias and a malformed alias each block saving for their own reason", async () => {
  const user = userEvent.setup();
  render(<Harness usedAliases={["successes"]} />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  const alias = screen.getByLabelText("Name in the formula");

  await user.clear(alias);
  await user.type(alias, "successes");
  expect(screen.getByText("Another input already uses successes.")).toBeTruthy();
  expect(saveButton().disabled).toBeTrue();

  await user.clear(alias);
  await user.type(alias, "Errors");
  expect(
    screen.getByText("Use lowercase letters, digits, and underscores, starting with a letter or underscore."),
  ).toBeTruthy();
  expect(screen.queryByText("Another input already uses Errors.")).toBeNull();
  expect(saveButton().disabled).toBeTrue();

  await user.clear(alias);
  await user.type(alias, "errors");
  expect(saveButton().disabled).toBeFalse();
});

test("the missing-value policy is offered as a decision", async () => {
  const user = userEvent.setup();
  const values: DerivedInputEditorValue[] = [];
  render(<Harness onConfirm={(value) => values.push(value)} />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  const policy = within(screen.getByRole("group", { name: "Missing value policy" }));
  expect(policy.getByRole("button", { name: "Omit the result point" })).toBeTruthy();
  await user.click(policy.getByRole("button", { name: "Use zero" }));
  await user.click(saveButton());
  expect(values[0]?.missingPolicy).toBe("zero");
});

test("a filter condition and typed value are each committed with one explicit click", async () => {
  const user = userEvent.setup();
  const values: DerivedInputEditorValue[] = [];
  render(<Harness onConfirm={(value) => values.push(value)} />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  await user.click(screen.getByRole("button", { name: "Add region condition" }));

  expect(screen.queryByRole("button", { name: "Add region condition" })).toBeNull();
  expect(saveButton().disabled).toBeTrue();
  const value = screen.getByRole("textbox", { name: "Filter 1 value" });
  await user.type(value, "us");
  await user.click(screen.getByRole("button", { name: "Add value" }));

  expect(within(screen.getByLabelText("Selected values for region")).getByText("us")).toBeTruthy();
  expect(saveButton().disabled).toBeFalse();
  await user.click(saveButton());
  expect(values[0]?.filters).toEqual([{ label: "region", op: "in", values: ["us"] }]);
});

test("the driver is never asked what to do when it has no value", async () => {
  const user = userEvent.setup();
  render(<Harness isDriver />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  // The driver supplies every row it owns, so the question does not arise.
  expect(screen.queryByRole("group", { name: "Missing value policy" })).toBeNull();
  expect(screen.queryByText("Use zero")).toBeNull();
  expect(screen.queryByText("Omit the result point")).toBeNull();
});

test("saving is the aggregate confirmation, so no checkbox repeats the question", async () => {
  const user = userEvent.setup();
  render(<Harness />);

  await pickSource(user, "Checkout errors", /Checkout errors/);
  expect(screen.queryByRole("checkbox", { name: /confirm/i })).toBeNull();
  expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
});

test("a failed catalog load offers a retry instead of an empty picker", async () => {
  const user = userEvent.setup();
  const retried = mock(() => {});
  render(<Harness catalogStatus="error" onRetryCatalog={retried} />);

  expect(screen.getByText("The metric catalog could not be loaded.")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Metric version" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(retried).toHaveBeenCalledTimes(1);
});

// ---------------------------------------------------------------------------
// DerivedInputsStep
// ---------------------------------------------------------------------------

function Step({ initial }: { initial: DerivedAuthoringState }) {
  const [state, setState] = useState(initial);
  return (
    <DerivedInputsStep
      state={state}
      catalog={sources}
      catalogStatus="ready"
      valueDiscoveryRange={{ fromLocal: "2026-08-03T00:00", toLocal: "2026-08-03T01:00" }}
      onChange={setState}
      onRetryCatalog={() => {}}
    />
  );
}

/** Drive the real modal transaction, because the step owns the complete input commit. */
async function addInput(user: UserEvent, needle: string, optionName: RegExp) {
  await user.click(screen.getByRole("button", { name: "Add input" }));
  await pickSource(user, needle, optionName);
  const editor = screen.getByRole("dialog", { name: "Add input" });
  await user.click(within(editor).getByRole("button", { name: "Add input" }));
}

/** A configured input, built through the same transition the dialog commits. */
function withInput(state: DerivedAuthoringState, alias: string, name: string): DerivedAuthoringState {
  return addConfiguredInput(state, {
    alias,
    source: sourceNamed(name, 1),
    aggregation: "sum",
    percentileLevel: null,
    filters: [],
    missingPolicy: "omit",
  });
}

test("the step opens as a blank workspace with one way forward", () => {
  render(<Step initial={blankDerivedState("00000000-0000-4000-8000-000000000001")} />);

  expect(screen.getByText("No inputs yet")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "Add input" })).toHaveLength(1);
  expect(screen.queryAllByRole("radio")).toHaveLength(0);
  expect(screen.queryByRole("radiogroup")).toBeNull();
});

test("two added inputs read back as dense rows carrying every decision", async () => {
  const user = userEvent.setup();
  render(<Step initial={blankDerivedState("00000000-0000-4000-8000-000000000001")} />);

  await addInput(user, "Checkout errors", /Checkout errors/);
  await addInput(user, "Checkout successes", /Checkout successes/);

  const rows = screen.getAllByRole("article");
  expect(rows).toHaveLength(2);

  const first = within(rows[0]!);
  expect(first.getByText("checkout_errors")).toBeTruthy();
  expect(first.getByText("Checkout errors v1")).toBeTruthy();
  expect(first.getByText("Sum")).toBeTruthy();
  expect(first.getByText("None")).toBeTruthy();
  // Driver rows intentionally omit a missing-policy summary.
  expect(first.queryByText("shapes rows")).toBeNull();

  const second = within(rows[1]!);
  expect(second.getByText("checkout_successes")).toBeTruthy();
  expect(second.getByText("Checkout successes v1")).toBeTruthy();
  expect(second.getByText("Missing values omit the result.")).toBeTruthy();
});

test("exactly one input is primary and choosing another moves the selection", async () => {
  const user = userEvent.setup();
  render(<Step initial={withInput(withInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), "errors", "Checkout errors"), "successes", "Checkout successes")} />);

  const group = screen.getByRole("radiogroup", { name: "Input that shapes result rows" });
  const radios = within(group).getAllByRole("radio");
  expect(radios).toHaveLength(2);
  expect(radios.filter((radio) => radio.getAttribute("aria-checked") === "true")).toHaveLength(1);
  expect(screen.getByRole("radio", { name: "errors shapes result rows" }).getAttribute("aria-checked")).toBe("true");

  await user.click(screen.getByRole("radio", { name: "successes shapes result rows" }));

  expect(screen.getByRole("radio", { name: "successes shapes result rows" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("radio", { name: "errors shapes result rows" }).getAttribute("aria-checked")).toBe("false");
});

test("the step states how much of the input budget is spent", () => {
  render(<Step initial={withInput(withInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), "errors", "Checkout errors"), "successes", "Checkout successes")} />);

  expect(screen.getByText("2 of 8")).toBeTruthy();
});

test("removing an unreferenced input is immediate", async () => {
  const user = userEvent.setup();
  render(<Step initial={withInput(withInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), "errors", "Checkout errors"), "successes", "Checkout successes")} />);

  await user.click(screen.getByRole("button", { name: "Remove input successes" }));

  // Nothing was lost, so nothing is asked.
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getAllByRole("radio")).toHaveLength(1);
});

test("removing an input the formula names warns once and waits for the explicit confirm", async () => {
  const user = userEvent.setup();
  const base = withInput(withInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), "errors", "Checkout errors"), "successes", "Checkout successes");
  render(<Step initial={setFormulaText(base, "errors / successes")} />);

  await user.click(screen.getByRole("button", { name: "Remove input successes" }));

  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(within(alerts[0]!).getByText("Removing successes also clears the formula, which names successes.")).toBeTruthy();
  // The warning is a gate, not a notification: the input is still there.
  expect(screen.getAllByRole("radio")).toHaveLength(2);

  await user.click(screen.getByRole("button", { name: "Remove successes anyway" }));
  expect(screen.getAllByRole("radio")).toHaveLength(1);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a removal that would discard the alignment names that before proceeding", async () => {
  const user = userEvent.setup();
  let base = withInput(withInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), "errors", "Checkout errors"), "successes", "Checkout successes");
  base = addDimension(base, "region", "region", () => "dimension-1");
  base = connectInputDimension(base, 1, "dimension-1", { kind: "match", sourceLabelName: "region" });
  render(<Step initial={base} />);

  // Dropping the driver re-seats the row set, which withdraws every answer that
  // was given against the old driver's labels.
  await user.click(screen.getByRole("button", { name: "Remove input errors" }));

  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(within(alerts[0]!).getByText("Removing errors also clears every alignment answer.")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Keep errors" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getAllByRole("radio")).toHaveLength(2);
});

test("an edited input reopens with its own configuration and saves back atomically", async () => {
  const user = userEvent.setup();
  const base = withInput(withInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), "errors", "Checkout errors"), "successes", "Checkout successes");
  render(<Step initial={base} />);

  await user.click(screen.getByRole("button", { name: "Edit input successes" }));
  expect(screen.getByRole("heading", { name: "Edit successes" })).toBeTruthy();
  const alias = screen.getByLabelText("Name in the formula");
  expect(alias).toHaveProperty("value", "successes");

  await user.clear(alias);
  await user.type(alias, "wins");
  await user.click(screen.getByRole("button", { name: "Save input" }));

  expect(screen.getByRole("radio", { name: "wins shapes result rows" })).toBeTruthy();
  expect(screen.queryByRole("radio", { name: "successes shapes result rows" })).toBeNull();
});

test("the editor value of a configured input round-trips through the dialog unchanged", async () => {
  const user = userEvent.setup();
  const base = withInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), "errors", "Checkout errors");
  const value = inputEditorValue(base.draft.inputs[0]!, sourceNamed("Checkout errors", 1));
  const values: DerivedInputEditorValue[] = [];
  render(<Harness mode="edit" value={value} isDriver onConfirm={(next) => values.push(next)} />);

  await user.click(screen.getByRole("button", { name: "Save input" }));
  expect(values).toEqual([value]);
});

test("input offsets save fixed durations and invalid edits cannot save the previous value", async () => {
  const user = userEvent.setup();
  const confirmed = mock((_value: DerivedInputEditorValue) => {});
  const value: DerivedInputEditorValue = { source: sources[0]!, alias: "yesterday", aggregation: "sum", percentileLevel: null, filters: [], missingPolicy: "omit", offsetSeconds: 86400 };
  render(<Harness value={value} onConfirm={confirmed} />);
  const offset = screen.getByRole("textbox", { name: "Time offset" });
  expect((offset as HTMLInputElement).value).toBe("1d");
  await user.clear(offset);
  await user.type(offset, "1w");
  await user.click(saveButton());
  expect(confirmed.mock.calls[0]![0].offsetSeconds).toBe(604800);
  await user.clear(offset);
  await user.type(offset, "1s");
  expect(saveButton().disabled).toBe(true);
  await user.clear(offset);
  await user.type(offset, "invalid");
  expect(saveButton().disabled).toBe(true);
  await user.clear(offset);
  expect(saveButton().disabled).toBe(false);
  await user.click(saveButton());
  expect(confirmed.mock.calls.at(-1)![0].offsetSeconds).toBeUndefined();
});
