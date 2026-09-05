import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { AuthoringWorkspace, GuidedAuthoringWorkspace } from "./wizard";

afterEach(cleanup);

test("the authoring workspace mounts each story pane once and exposes one commit action", () => {
  render(
    <AuthoringWorkspace
      source={{ label: "Source", content: <input aria-label="source field" /> }}
      definition={{ label: "Definition", content: <input aria-label="definition field" /> }}
      result={{ label: "Result", content: <output aria-label="result evidence">ready</output> }}
      summary={<span>summary</span>}
      actions={<Button>Publish</Button>}
    />,
  );

  expect(screen.getAllByLabelText("source field")).toHaveLength(1);
  expect(screen.getAllByLabelText("definition field")).toHaveLength(1);
  expect(screen.getAllByLabelText("result evidence")).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Publish" })).toHaveLength(1);
});

test("the narrow result disclosure changes the one mounted result body", async () => {
  const user = userEvent.setup();
  render(
    <AuthoringWorkspace
      source={{ label: "Source", content: null }}
      definition={{ label: "Definition", content: null }}
      result={{ label: "Result", content: <output aria-label="result evidence">ready</output> }}
      summary={<span>summary</span>}
      actions={<Button>Save</Button>}
    />,
  );

  const toggle = screen.getByRole("button", { name: "Show result" });
  const result = screen.getByLabelText("result evidence").parentElement!;
  expect(result.className).toContain("max-[900px]:hidden");
  await user.click(toggle);
  expect(screen.getByRole("button", { name: "Hide result" })).toBeTruthy();
  expect(result.className).not.toContain("max-[900px]:hidden");
});

test("guided authoring shows one decision and preserves caller-owned draft state", async () => {
  const user = userEvent.setup();

  function Harness() {
    const [step, setStep] = useState(0);
    const [name, setName] = useState("");
    return (
      <GuidedAuthoringWorkspace
        currentStep={step}
        onStepChange={setStep}
        recipe={<><strong>checkout</strong><span>→</span><strong>{name || "value pending"}</strong></>}
        steps={[
          {
            id: "choose",
            label: "Choose",
            title: "Choose a value",
            content: <input aria-label="Metric value" value={name} onChange={(event) => setName(event.target.value)} />,
          },
          {
            id: "shape",
            label: "Shape",
            title: "Shape the metric",
            content: <output aria-label="Saved choice">{name}</output>,
          },
          {
            id: "review",
            label: "Review",
            title: "Review the metric",
            content: <output>{name}</output>,
          },
        ]}
        actions={<Button>Create metric</Button>}
      />
    );
  }

  render(<Harness />);
  expect(screen.getByRole("heading", { name: "Choose a value" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Shape the metric" })).toBeNull();
  await user.type(screen.getByLabelText("Metric value"), "duration_ms");
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByLabelText("Saved choice").textContent).toBe("duration_ms");
  expect(screen.getByRole("heading", { name: "Shape the metric" })).toBe(document.activeElement as HTMLElement);
  await user.click(screen.getByRole("button", { name: /1 Choose/ }));
  expect((screen.getByLabelText("Metric value") as HTMLInputElement).value).toBe("duration_ms");
});

test("guided authoring blocks only the current transition", () => {
  render(
    <GuidedAuthoringWorkspace
      currentStep={0}
      onStepChange={() => {}}
      steps={[
        { id: "choose", label: "Choose", title: "Choose", content: null, blocked: "Choose a value first." },
        { id: "review", label: "Review", title: "Review", content: null },
      ]}
      actions={<Button>Create metric</Button>}
    />,
  );
  expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBeTrue();
  expect(screen.getByRole("status").textContent).toBe("Choose a value first.");
});
