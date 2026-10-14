import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorView } from "@codemirror/view";
import { currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { expressionPayloadPaths } from "@/lib/ui/payload-paths";
import { ZenExpressionEditor } from "./zen-expression-editor";

afterEach(cleanup);

const baseProps = {
  id: "polished-expression", label: "Value expression", onChange: () => {},
  fields: expressionPayloadPaths('{"results":[{"won":true}]}'),
  diagnostics: [], checking: false, context: "Whole event", feedbackKey: "example-1",
  expected: "number" as const, hasExample: true, onTest: () => {},
};

for (const expected of ["number", "array"] as const) test(`${expected} editors default to compact viewports and expand without resetting the editor`, async () => {
  const props = {...baseProps, expected};
  const mounted = render(<ZenExpressionEditor {...props} value="filter(results, #.won)" />);
  const viewport = mounted.container.querySelector("#polished-expression-viewport")!;
  const content = mounted.container.querySelector<HTMLElement>(".cm-content")!;
  const editor = EditorView.findFromDOM(content)!;
  const output = screen.getByLabelText("Returned value");
  expect(viewport.classList.contains("h-14")).toBeTrue();
  expect(output.classList.contains("h-16")).toBeTrue();
  await act(async()=>editor.dispatch({selection:{anchor:19}}));
  await userEvent.click(screen.getByRole("button",{name:"Expand editor"}));
  expect(viewport.classList.contains("h-72")).toBeTrue();
  expect(output.classList.contains("h-32")).toBeTrue();
  expect(screen.getByRole("button",{name:"Collapse editor"}).getAttribute("aria-expanded")).toBe("true");
  expect(EditorView.findFromDOM(content)).toBe(editor);
  expect(editor.state.selection.main.head).toBe(19);
  await userEvent.click(screen.getByRole("button",{name:"Collapse editor"}));
  expect(viewport.classList.contains("h-14")).toBeTrue();
  expect(output.classList.contains("h-16")).toBeTrue();
  mounted.rerender(<ZenExpressionEditor {...props} value={'map(\nresults,\n#.score\n)'} checking />);
  expect(viewport.classList.contains("h-14")).toBeTrue();
  expect(EditorView.findFromDOM(content)).toBe(editor);
});

test("ordinary fields are neutral and function/callback syntax is not an error signal", () => {
  const mounted = render(<ZenExpressionEditor {...baseProps} value="len(filter(results, #.won == true))" />);
  expect(mounted.container.querySelector(".zen-token-function")?.textContent).toBe("len");
  expect([...mounted.container.querySelectorAll(".zen-token-field")].map((element) => element.textContent)).toContain("won");
  expect(mounted.container.querySelector(".zen-token-callback")?.textContent).toBe("#");
  expect(mounted.container.querySelector(".zen-token-literal")?.textContent).toBe("true");
  expect(mounted.container.querySelector(".cm-lintRange-error")).toBeNull();
});

test("reference prose is opt-in and cursor help occupies one stable non-live row", async () => {
  const mounted = render(<ZenExpressionEditor {...baseProps} value="filter(results, #.won)" />);
  const help = screen.getByLabelText("Parameter help");
  expect(help.getAttribute("aria-live")).toBeNull();
  expect(screen.queryByRole("button", { name: "Functions & methods" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Language reference" }));
  expect(screen.getByRole("button", { name: "Functions & methods" })).toBeTruthy();
  const content = mounted.container.querySelector<HTMLElement>(".cm-content")!;
  const view = EditorView.findFromDOM(content)!;
  await act(async () => view.dispatch({ selection: { anchor: 19 } }));
  expect(screen.getByLabelText("Parameter help")).toBe(help);
  expect(within(help).queryByText(/Example:/)).toBeNull();
});

test("syntax errors appear only after a pause without replacing the feedback frame", async () => {
  const mounted = render(<ZenExpressionEditor {...baseProps} value="1" evaluation={{ state: "value", kind: "number", text: "1" }} />);
  const frame = screen.getByLabelText("Expression result");
  const diagnosticRow = screen.getByLabelText("Expression diagnostics");
  mounted.rerender(<ZenExpressionEditor {...baseProps} value="1 +" diagnostics={[{
    code: "zen_parse_error", section: "value", start: 3, end: 3, message: "Unexpected end",
  }]} evaluation={{ state: "value", kind: "number", text: "1", stale: true }} />);
  expect(within(diagnosticRow).queryByRole("button")).toBeNull();
  expect(screen.getByText("Previous result")).toBeTruthy();
  expect(mounted.container.querySelector(".cm-lintRange-error")).toBeNull();
  await waitFor(() => expect(within(diagnosticRow).getByRole("button")).toBeTruthy());
  expect(screen.getByLabelText("Expression result")).toBe(frame);
  await waitFor(() => expect(mounted.container.querySelector(".cm-lintRange-error, .cm-lintPoint-error")).toBeTruthy());
});

test("CodeMirror offers array item fields at #. and retains the same editor during feedback updates", async () => {
  const source = "filter(results, #.)";
  const props = {
    id: "test-expression", label: "Value expression", value: source, onChange: () => {},
    fields: expressionPayloadPaths('{"results":[{"won":true,"score":2.5}]}'),
    diagnostics: [], checking: false, context: "Whole event", feedbackKey: "example-1", expected: "number" as const,
    hasExample: true, onTest: () => {},
  };
  const mounted = render(<ZenExpressionEditor {...props} />);
  const content = mounted.container.querySelector<HTMLElement>(".cm-content")!;
  const view = EditorView.findFromDOM(content)!;
  expect(view).toBeTruthy();
  await act(async () => {
    view.dispatch({ selection: { anchor: source.indexOf("#.") + 2 } });
    startCompletion(view);
  });
  await waitFor(() => expect(currentCompletions(view.state).map((option) => option.label)).toContain("#.won"));
  expect(currentCompletions(view.state).map((option) => option.label)).not.toContain("year");
  mounted.rerender(<ZenExpressionEditor {...props} checking evaluation={{ state: "value", kind: "array", text: '[{"won":true}]', stale: true }} />);
  expect(EditorView.findFromDOM(content)).toBe(view);
});
