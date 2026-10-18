import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo, useState } from "react";

import { DerivedCalculateStep, DerivedFormulaEditor } from "@/components/console/derived-formula-editor";
import { MAX_DERIVED_FORMULA_NODES } from "@/lib/db/metadata-types";
import {
  addConfiguredInput,
  blankDerivedState,
  compileFormulaExpression,
  setFormulaText,
  type DerivedAuthoringState,
  type SourceCatalog,
} from "@/lib/ui/derived-authoring-model";

afterEach(cleanup);

const CATALOG: SourceCatalog = [
  {
    namespaceId: "00000000-0000-4000-8000-000000000001",
    definitionId: "def-errors",
    definitionName: "checkout errors",
    sourceMetricVersionId: "ver-errors-1",
    version: 1,
    valueType: "numeric",
    granularitySeconds: 30,
    labels: ["region"],
    isCurrent: true,
  },
  {
    namespaceId: "00000000-0000-4000-8000-000000000001",
    definitionId: "def-successes",
    definitionName: "checkout successes",
    sourceMetricVersionId: "ver-successes-1",
    version: 1,
    valueType: "numeric",
    granularitySeconds: 30,
    labels: ["region"],
    isCurrent: true,
  },
];

/** Two configured inputs, exactly as the input dialog would have committed them. */
function seededState(): DerivedAuthoringState {
  return ["errors", "successes"].reduce(
    (state, alias, index) =>
      addConfiguredInput(state, {
        alias,
        source: CATALOG[index]!,
        aggregation: "sum",
        percentileLevel: null,
        filters: [],
        missingPolicy: "omit",
      }),
    blankDerivedState("00000000-0000-4000-8000-000000000001"),
  );
}

/**
 * The editor is controlled and stateless about meaning: the owner recompiles on
 * every keystroke, which is the contract the wizard actually implements.
 */
function Editor({ initial = "" }: { initial?: string }) {
  const inputs = useMemo(() => seededState().draft.inputs, []);
  const [text, setText] = useState(initial);
  return (
    <DerivedFormulaEditor
      value={text}
      inputs={inputs}
      catalog={CATALOG}
      compilation={compileFormulaExpression(text, inputs)}
      maxNodes={MAX_DERIVED_FORMULA_NODES}
      onChange={setText}
    />
  );
}

function Calculate({ initial = "" }: { initial?: string }) {
  const [state, setState] = useState(() => setFormulaText(seededState(), initial));
  return <DerivedCalculateStep state={state} catalog={CATALOG} onChange={setState} />;
}

/** A single pinned input, which the input dialog makes the driver by itself. */
function singleInputState(): DerivedAuthoringState {
  return addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), {
    alias: "requests",
    source: CATALOG[0]!,
    aggregation: "sum",
    percentileLevel: null,
    filters: [],
    missingPolicy: "omit",
  });
}

function CalculateSingle() {
  const [state, setState] = useState(singleInputState);
  return <DerivedCalculateStep state={state} catalog={CATALOG} onChange={setState} />;
}

function formulaField(): HTMLInputElement {
  return screen.getByRole("combobox", { name: "Formula" }) as HTMLInputElement;
}

test("a complete expression is echoed back as its parse and its node cost", async () => {
  const user = userEvent.setup();
  render(<Editor />);

  await user.type(formulaField(), "100 * errors / (errors + successes)");

  // The glyph rendering is the operator's proof that the text they wrote is the
  // tree that will run — including the grouping the parser inferred.
  expect(screen.getByText("100 × errors ÷ (errors + successes)")).toBeTruthy();
  expect(screen.getByText("7/64")).toBeTruthy();
});

test("an incomplete expression marks the field invalid and points at the offending span", async () => {
  const user = userEvent.setup();
  render(<Editor />);

  const input = formulaField();
  await user.type(input, "100 * errors /");

  expect(input.getAttribute("aria-invalid")).toBe("true");
  const described = document.getElementById(input.getAttribute("aria-describedby")!);
  expect(described).toBeTruthy();
  expect(described!.textContent).toContain("A value is expected here");
  // The caret line locates the failure at the end of the text, not at the start.
  expect(described!.querySelector("pre")!.textContent).toBe(`100 * errors /\n${" ".repeat(14)}^`);
});

test("a completion replaces the identifier under the caret and keeps the text after it", async () => {
  const user = userEvent.setup();
  render(<Editor initial="100 * er + successes" />);

  const input = formulaField();
  input.focus();
  input.setSelectionRange(8, 8);
  fireEvent.select(input);
  fireEvent.keyDown(input, { key: " ", ctrlKey: true });

  await user.click(await screen.findByRole("option", { name: /^errors/ }));

  expect(input.value).toBe("100 * errors + successes");
});

test("Tab accepts the first suggestion", async () => {
  const user = userEvent.setup();
  render(<Editor />);

  const input = formulaField();
  await user.type(input, "err");
  await user.tab();

  expect(input.value).toBe("errors");
});

test("Ctrl+Space offers every input when there is no prefix to complete", async () => {
  render(<Editor />);

  const input = formulaField();
  input.focus();
  fireEvent.keyDown(input, { key: " ", ctrlKey: true });

  const options = await screen.findAllByRole("option");
  expect(options).toHaveLength(2);
  expect(screen.getByRole("option", { name: /^errors/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /^successes/ })).toBeTruthy();
});

test("an input the formula never names is marked unused", async () => {
  const user = userEvent.setup();
  render(<Editor />);

  await user.type(formulaField(), "errors");

  expect(screen.getByText("successes unused")).toBeTruthy();
  expect(screen.queryByText("errors unused")).toBeNull();
});

test("a template is optional, writes editable text, and then gets out of the way", async () => {
  const user = userEvent.setup();
  render(<Calculate />);

  // Templates are behind a disclosure: an empty formula is not a template picker.
  expect(screen.queryByLabelText("Template")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Use a template" }));
  expect(screen.getByLabelText("Template")).toBeTruthy();

  const apply = screen.getByRole("button", { name: "Use Error share" });
  expect(apply.hasAttribute("disabled")).toBeTrue();

  await user.click(screen.getByLabelText("Errors"));
  await user.click(await screen.findByRole("option", { name: "errors" }));
  await user.click(screen.getByLabelText("Successes"));
  await user.click(await screen.findByRole("option", { name: "successes" }));

  expect(apply.hasAttribute("disabled")).toBeFalse();
  await user.click(apply);

  const input = formulaField();
  expect(input.value).toBe("100 * errors / (errors + successes)");

  // The template wrote text, not a locked expression.
  await user.type(input, " + 1");
  expect(input.value).toBe("100 * errors / (errors + successes) + 1");
});

test("applying a template over existing text says it replaces the formula", async () => {
  const user = userEvent.setup();
  render(<Calculate initial="errors" />);

  await user.click(screen.getByRole("button", { name: "Use a template" }));

  expect(screen.getByRole("button", { name: "Replace formula" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Use Error share" })).toBeNull();
});

test("a template whose operands are the same input cannot be applied", async () => {
  const user = userEvent.setup();
  render(<Calculate />);

  await user.click(screen.getByRole("button", { name: "Use a template" }));
  await user.click(screen.getByLabelText("Errors"));
  await user.click(await screen.findByRole("option", { name: "errors" }));
  await user.click(screen.getByLabelText("Successes"));
  await user.click(await screen.findByRole("option", { name: "errors" }));

  expect(screen.getByRole("button", { name: "Use Error share" }).hasAttribute("disabled")).toBeTrue();
  expect(screen.getByText("Error share needs a different input for each of Errors and Successes.")).toBeTruthy();
});

test("formula shortcuts insert aliases and operators without replacing free text", async () => {
  const user = userEvent.setup();
  render(<Calculate />);

  await user.click(screen.getByRole("button", { name: /^errors$/ }));
  await user.click(screen.getByRole("button", { name: "Insert ÷" }));
  await user.click(screen.getByRole("button", { name: /^successes$/ }));

  expect(formulaField()).toHaveProperty("value", "errors / successes");
  expect(screen.getAllByRole("button", { name: /^Insert / })).toHaveLength(6);
});

test("one pinned input is enough to write the calculation", async () => {
  const user = userEvent.setup();
  render(<CalculateSingle />);

  expect(screen.queryByText("Pin an input before writing the calculation.")).toBeNull();
  expect(screen.getByText("Inputs you can name")).toBeTruthy();
  expect(screen.getAllByText("requests").length).toBeGreaterThan(0);

  await user.type(formulaField(), "requests * 100");

  expect(screen.getByText("requests × 100")).toBeTruthy();
  expect(screen.queryByText("requests unused")).toBeNull();
});

test("an untouched formula is neutral, and Enter inserts a line without accepting completion", async () => {
  const user = userEvent.setup();
  render(<Editor />);
  const input = formulaField();
  expect(input.getAttribute("aria-invalid")).toBeNull();
  await user.type(input, "errors");
  await user.keyboard("{Enter}");
  await user.type(input, "+ successes");
  expect(input.value).toBe("errors\n+ successes");
  expect(input.getAttribute("aria-invalid")).toBeNull();
  expect(document.getElementById("derived-formula-parsed")?.textContent).toBe("errors + successes");
});
