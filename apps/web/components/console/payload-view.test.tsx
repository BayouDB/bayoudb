import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";

import { PayloadView } from "@/components/console/payload-view";

afterEach(cleanup);

test("renders a distinct, numbered payload listing", () => {
  const { container } = render(<PayloadView json='{"payload":{"amount":42}}' label="Grounding payload" />);

  expect(screen.getByLabelText("Grounding payload").className).toContain("bg-surface-inset");
  expect(container.querySelectorAll("[data-line-number]")).toHaveLength(5);
});
