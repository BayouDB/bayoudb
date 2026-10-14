import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ZenExpressionResult } from "./zen-expression-result";

afterEach(cleanup);

test("shows an incompatible array's contents and discloses counting guidance on request", async () => {
  render(<ZenExpressionResult evaluation={{ state: "value", kind: "array", text: '[{"won":true}]' }} expected="number" hasExample hasExpression />);
  expect(screen.getByText("array")).toBeTruthy();
  expect(screen.getByLabelText("Returned value").textContent?.trim()).toBe('[{"won":true}]');
  expect(screen.getByText("Requires number")).toBeTruthy();
  expect(screen.queryByText(/Use len/)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Inspect result" }));
  expect(screen.getByText(/Use len/)).toBeTruthy();
});

test("inspection gives highlighted structured output room without expanding the editor", async () => {
  const text = '[{"id":9007199254740993,"name":"Ada","won":true,"score":42.5}]';
  render(<ZenExpressionResult evaluation={{state:"value",kind:"array",text}} expected="array" hasExample hasExpression />);
  const preview = screen.getByLabelText("Returned value");
  expect(preview.classList.contains("h-16")).toBeTrue();
  expect(preview.querySelector(".text-syntax-key")).toBeTruthy();
  expect(preview.querySelector(".text-syntax-string")?.textContent).toBe('"Ada"');
  expect(preview.textContent).toContain("9007199254740993");
  expect(screen.queryByRole("button",{name:"Result details"})).toBeNull();
  const trigger = screen.getByRole("button",{name:"Inspect result"});
  await userEvent.click(trigger);
  const dialog = screen.getByRole("dialog",{name:"Expression result"});
  const output = within(dialog).getByRole("region",{name:"Inspected output"});
  expect(output.textContent).toContain('    "id": 9007199254740993');
  expect(output.querySelector(".text-syntax-literal")?.textContent).toBe("9007199254740993");
  expect(dialog.classList.contains("sm:max-w-3xl")).toBeTrue();
  expect(preview.classList.contains("h-16")).toBeTrue();
  await userEvent.keyboard("{Escape}");
  await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(()=>expect(document.activeElement).toBe(trigger));
});

test("inspection preserves truncation and stale-result warnings, then clears obsolete output", async () => {
  const view = render(<ZenExpressionResult evaluation={{state:"value",kind:"array",text:'[{"score":42.5},…',truncated:true,stale:true}} expected="array" hasExample hasExpression />);
  await userEvent.click(screen.getByRole("button",{name:"Inspect result"}));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("region",{name:"Inspected output"}).textContent).toContain('[{"score":42.5},…');
  expect(within(dialog).getByText(/Only the bounded preview/)).toBeTruthy();
  expect(within(dialog).getByText(/not evidence for the current expression/)).toBeTruthy();
  expect(within(dialog).queryByText("Compatible")).toBeNull();
  view.rerender(<ZenExpressionResult expected="array" hasExpression />);
  expect(within(dialog).getByRole("region",{name:"Inspected output"}).textContent).not.toContain("42.5");
  expect(within(dialog).getByText(/Attach a test example/)).toBeTruthy();
});

test("keeps previous output visible while updating without claiming compatibility", () => {
  const view = render(<ZenExpressionResult evaluation={{ state: "value", kind: "number", text: "2" }} expected="number" hasExample hasExpression />);
  expect(screen.getByText("Compatible")).toBeTruthy();
  view.rerender(<ZenExpressionResult evaluation={{ state: "value", kind: "number", text: "2", stale: true }} expected="number" hasExample hasExpression />);
  expect(screen.getByText("2")).toBeTruthy();
  expect(screen.getByText("Previous result")).toBeTruthy();
  expect(screen.queryByText("Compatible")).toBeNull();
  expect(screen.getByLabelText("Expression result").getAttribute("aria-busy")).toBe("true");
});

test("distinguishes missing data, evaluation failures, and unavailable examples", () => {
  const view = render(<ZenExpressionResult evaluation={{ state: "missing" }} expected="number" hasExample hasExpression />);
  expect(screen.getByText(/Returned null/)).toBeTruthy();
  view.rerender(<ZenExpressionResult evaluation={{ state: "error", message: "Cannot subtract a string" }} expected="number" hasExample hasExpression />);
  expect(screen.getByText("Cannot subtract a string")).toBeTruthy();
  view.rerender(<ZenExpressionResult expected="number" hasExpression />);
  expect(screen.getByText(/Attach a test example/)).toBeTruthy();
});

test("valid strings and booleans are annotated separately from syntax", () => {
  const view = render(<ZenExpressionResult evaluation={{ state: "value", kind: "string", text: '"winner"', truncated: true }} expected="string" hasExample hasExpression />);
  expect(screen.getByText("string")).toBeTruthy();
  expect(screen.getByText("Compatible")).toBeTruthy();
  expect(screen.getByText("Value preview truncated.")).toBeTruthy();
  view.rerender(<ZenExpressionResult evaluation={{ state: "value", kind: "boolean", text: "false" }} expected="boolean" hasExample hasExpression />);
  expect(screen.getByText("Compatible")).toBeTruthy();
  expect(screen.getByText("false")).toBeTruthy();
});

test("array sources report member compatibility without confusing it with the array type", async () => {
  render(<ZenExpressionResult expected="array" hasExample hasExpression evaluation={{
    state:"value",kind:"array",text:'[{"score":42.5}, 7]',
    discovery:{eventPaths:[],itemPaths:[],arrayPaths:[],sourceState:"array",candidates:2,itemObjects:1,error:null},
  }} />);
  expect(screen.getByText("Check array items")).toBeTruthy();
  expect(screen.getByText("array")).toBeTruthy();
  await userEvent.click(screen.getByRole("button",{name:"Inspect result"}));
  expect(screen.getByText(/1 selected items are not objects/)).toBeTruthy();
});
