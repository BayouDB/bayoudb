import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";

import { PathField } from "@/components/console/path-field";

afterEach(cleanup);

test("path readouts follow replacement samples without retaining cached values", () => {
  const props = { label: "Value path", value: "amount", onChange: () => {}, paths: [] };
  const { rerender } = render(<PathField {...props} payload='{"amount":9007199254740993}' />);
  expect(screen.getByText("9007199254740993")).toBeTruthy();
  rerender(<PathField {...props} payload='{"amount":42.5}' />);
  expect(screen.getByText("42.5")).toBeTruthy();
  expect(screen.queryByText("9007199254740993")).toBeNull();
  rerender(<PathField {...props} payload="{}" />);
  expect(screen.getByText(/not present in this sample/i)).toBeTruthy();
  expect(screen.queryByText("42.5")).toBeNull();
});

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

test("the path input stays within its bordered group when hovered", () => {
  render(
    <PathField
      label="Value path"
      value="payload.amount"
      onChange={() => {}}
      paths={[]}
      payload='{"payload":{"amount":42}}'
    />,
  );
  expect(screen.getByRole("combobox", { name: "Value path" }).className).toContain("h-full");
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
  expect(screen.getByRole("status", { name: "Path is not present in selected sample" })).toBeTruthy();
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

test("a safely escaped array-field selection is treated as an expression, not an absent path", () => {
  render(<PathField label="Array field" mode="expression" value='payload["score-items"]'
    onChange={()=>{}} paths={[]} payload='{"payload":{"score-items":[{"score":42.5}]}}'
    evaluation={{state:"value",kind:"array",text:'[{"score":42.5}]'}} />);
  expect(screen.getByText('[{"score":42.5}]')).toBeTruthy();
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

test("a resolved static path shows a valid status in the input", () => {
  render(
    <PathField
      label="Label event path"
      value="duration_ms"
      onChange={() => {}}
      paths={[]}
      payload='{"duration_ms":50}'
    />,
  );
  expect(screen.getByRole("status", { name: "Path is valid" })).toBeTruthy();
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

test("an expression shows its valid Zen status in the input", () => {
  render(
    <PathField
      label="Value expression"
      value="payload.amount / 100"
      onChange={() => {}}
      paths={[]}
      payload='{"payload":{"amount":42}}'
      mode="expression"
      validationState="valid"
    />,
  );
  expect(screen.getByRole("status", { name: "Zen expression is valid" })).toBeTruthy();
});

test("an expression shows its invalid Zen status in the input", () => {
  render(
    <PathField
      label="Filter expression"
      value="payload.amount /"
      onChange={() => {}}
      paths={[]}
      payload='{"payload":{"amount":42}}'
      mode="expression"
      optional
      validationState="invalid"
    />,
  );
  expect(screen.getByRole("status", { name: "Zen expression is invalid" })).toBeTruthy();
});

test("an empty optional expression has no Zen validation status", () => {
  render(
    <PathField
      label="Filter expression"
      value=""
      onChange={() => {}}
      paths={[]}
      payload="{}"
      mode="expression"
      optional
    />,
  );
  expect(screen.queryByRole("status", { name: /Zen expression/i })).toBeNull();
});

test("an optional expression can be removed from its field header", () => {
  let removed = false;
  render(
    <PathField
      label="Filter expression"
      value="eventName == 'checkout'"
      onChange={() => {}}
      paths={[]}
      payload="{}"
      mode="expression"
      optional
      onRemove={() => {
        removed = true;
      }}
    />,
  );
  screen.getByRole("button", { name: "Remove" }).click();
  expect(removed).toBeTrue();
});

test("Tab accepts the first matching path suggestion", async () => {
  const changes: string[] = [];
  function Editor() {
    const [value, setValue] = useState("");
    return (
      <PathField
        label="Value path"
        value={value}
        onChange={(nextValue) => {
          changes.push(nextValue);
          setValue(nextValue);
        }}
        paths={[{ path: "payload.amount", kind: "number", preview: "42", leaf: true, depth: 2 }]}
        payload='{"payload":{"amount":42}}'
        mode="expression"
      />
    );
  }
  render(<Editor />);
  const input = screen.getByRole("combobox", { name: "Value path" });
  const user = userEvent.setup();
  await user.type(input, "pay");
  await user.tab();
  expect(changes).toEqual(["p", "pa", "pay", "payload.amount"]);
});

test("completion scopes are grouped once after relevance ranking", async () => {
  render(
    <PathField
      label="Value expression"
      value=""
      onChange={() => {}}
      paths={[
        { path: "item.alpha", kind: "number", preview: "1", leaf: true, depth: 2, group: "Current item" },
        { path: "event.alpha", kind: "number", preview: "1", leaf: true, depth: 2, group: "Whole event" },
        { path: "item.beta", kind: "number", preview: "2", leaf: true, depth: 2, group: "Current item" },
      ]}
      payload=""
      mode="expression"
    />,
  );
  const user = userEvent.setup();
  await user.type(screen.getByRole("combobox", { name: "Value expression" }), "a");
  expect(screen.getAllByText("Current item")).toHaveLength(1);
  expect(screen.getAllByText("Whole event")).toHaveLength(1);
});
