import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { PathField } from "@/components/console/path-field";

test("an editor without a grounding payload does not claim the path is absent", () => {
  const html = renderToStaticMarkup(
    <PathField
      label="Selector path"
      value="eventName"
      onChange={() => {}}
      paths={[]}
      payload=""
    />,
  );

  expect(html).not.toContain("not present in this sample");
});

test("a grounded editor still reports a genuinely absent path", () => {
  const html = renderToStaticMarkup(
    <PathField
      label="Value path"
      value="missing"
      onChange={() => {}}
      paths={[]}
      payload="{}"
    />,
  );

  expect(html).toContain("not present in this sample");
});

test("an evaluated expression renders its computed value instead of a missing-path claim", () => {
  const html = renderToStaticMarkup(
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

  expect(html).toContain("48");
  expect(html).toContain("number");
  expect(html).not.toContain("not present in this sample");
});

test("a locally resolved path wins over the evaluated readout", () => {
  const html = renderToStaticMarkup(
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

  expect(html).toContain("50");
  expect(html).not.toContain("not present in this sample");
});

test("an expression evaluating to null still reports the value as absent", () => {
  const html = renderToStaticMarkup(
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

  expect(html).toContain("not present in this sample");
});

test("a diagnostic renders a caret under the offending span", () => {
  const html = renderToStaticMarkup(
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

  expect(html).toContain("Expected a property");
  expect(html).toContain("payload.");
  expect(html).toContain("^");
});

test("an invalid evaluation renders its span when no diagnostics are supplied", () => {
  const html = renderToStaticMarkup(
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

  expect(html).toContain("Expected an expression");
  expect(html).toContain("^");
  expect(html).not.toContain("not present in this sample");
});
