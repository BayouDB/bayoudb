import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ZenExpressionResult } from "./zen-expression-result";

afterEach(cleanup);

test("shows an incompatible array's contents and discloses counting guidance on request", async () => {
  render(<ZenExpressionResult evaluation={{ state: "value", kind: "array", text: '[{"won":true}]' }} expected="number" hasExample hasExpression />);
  expect(screen.getByText("array")).toBeTruthy();
  expect(screen.getByText('[{"won":true}]')).toBeTruthy();
  expect(screen.getByText("Requires number")).toBeTruthy();
  expect(screen.queryByText(/Use len/)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Result details" }));
  expect(screen.getByText(/Use len/)).toBeTruthy();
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
  await userEvent.click(screen.getByRole("button",{name:"Result details"}));
  expect(screen.getByText(/1 selected items are not objects/)).toBeTruthy();
});
