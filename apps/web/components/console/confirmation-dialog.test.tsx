import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { useConfirmationDialog } from "./confirmation-dialog";

afterEach(cleanup);

function Harness() {
  const confirmation = useConfirmationDialog();
  const [result, setResult] = useState("idle");
  async function open() {
    const confirmed = await confirmation.confirm({
      title: "Disable collection?",
      description: "New matching events will no longer be collected.",
      confirmLabel: "Disable collection",
      variant: "destructive",
    });
    setResult(confirmed ? "confirmed" : "cancelled");
  }
  return (
    <>
      <Button type="button" onClick={open}>Open confirmation</Button>
      <output>{result}</output>
      {confirmation.dialog}
    </>
  );
}

test("cancel and Escape resolve false without stranding the caller", async () => {
  const user = userEvent.setup();
  render(<Harness />);

  await user.click(screen.getByRole("button", { name: "Open confirmation" }));
  expect(screen.getByText("Disable collection?")).toBeTruthy();
  expect(screen.getByText("New matching events will no longer be collected.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.getByText("cancelled")).toBeTruthy());

  await user.click(screen.getByRole("button", { name: "Open confirmation" }));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.getByText("cancelled")).toBeTruthy());
});

test("confirm resolves true through the destructive action", async () => {
  const user = userEvent.setup();
  render(<Harness />);

  await user.click(screen.getByRole("button", { name: "Open confirmation" }));
  await user.click(screen.getByRole("button", { name: "Disable collection" }));
  await waitFor(() => expect(screen.getByText("confirmed")).toBeTruthy());
  expect(screen.queryByText("Disable collection?")).toBeNull();
});
