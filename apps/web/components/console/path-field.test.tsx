import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";

import { PathField } from "@/components/console/path-field";

afterEach(cleanup);

test("an editor without a grounding payload does not claim the path is absent", () => {
  render(
    <PathField
      label="Selector path"
      value="eventName"
      onChange={() => {}}
      paths={[]}
      payload=""
    />,
  );
  expect(screen.queryByText(/not present in this sample/i)).toBeNull();
});

test("a grounded editor still reports a genuinely absent path", () => {
  render(
    <PathField
      label="Value path"
      value="missing"
      onChange={() => {}}
      paths={[]}
      payload="{}"
    />,
  );
  expect(screen.getByText(/not present in this sample/i)).toBeTruthy();
});

test("an evaluated expression renders its computed value instead of a missing-path claim", () => {
  render(
    <PathField
      label="Value path"
      value="duration_ms - 2"
      onChange={() => {}}
      paths={[]}
      payload='{"duration_ms": 50}'
      mode="expression"
      evaluation={{ state: "value", kind: "number", text: "48" }}
    />,
  );
  expect(screen.getByText("48")).toBeTruthy();
  expect(screen.getByText("number")).toBeTruthy();
  expect(screen.queryByText(/not present in this sample/i)).toBeNull();
});

test("a locally resolved path wins over the evaluated readout", () => {
  render(
    <PathField
      label="Value path"
      value="duration_ms"
      onChange={() => {}}
      paths={[]}
      payload='{"duration_ms": 50}'
      mode="expression"
      evaluation={{ state: "value", kind: "number", text: "50" }}
    />,
  );
  expect(screen.getByText("50")).toBeTruthy();
  expect(screen.queryByText(/not present in this sample/i)).toBeNull();
});

test("an expression evaluating to null still reports the value as absent", () => {
  render(
    <PathField
      label="Value path"
      value="missing + 0"
      onChange={() => {}}
      paths={[]}
      payload="{}"
      mode="expression"
      evaluation={{ state: "missing" }}
    />,
  );
  expect(screen.getByText(/not present in this sample/i)).toBeTruthy();
});

test("a diagnostic renders a caret under the offending span", () => {
  render(
    <PathField
      label="Value path"
      value="payload."
      onChange={() => {}}
      paths={[]}
      payload="{}"
      mode="expression"
      diagnostics={[{ code: "zen_parse_error", section: "value", start: 8, end: 8, message: "Expected a property" }]}
    />,
  );
  expect(screen.getByText("Expected a property")).toBeTruthy();
  expect(screen.getByText("payload.")).toBeTruthy();
  expect(screen.getByText("^")).toBeTruthy();
});

test("an invalid evaluation renders its span when no diagnostics are supplied", () => {
  render(
    <PathField
      label="Value path"
      value="duration_ms -"
      onChange={() => {}}
      paths={[]}
      payload="{}"
      mode="expression"
      evaluation={{ state: "invalid", start: 13, end: 13, message: "Expected an expression" }}
    />,
  );
  expect(screen.getByText("Expected an expression")).toBeTruthy();
  expect(screen.getByText("^")).toBeTruthy();
  expect(screen.queryByText(/not present in this sample/i)).toBeNull();
});