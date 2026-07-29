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
