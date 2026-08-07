import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { TestEventSeed } from "./first-run-provider";
import { useFirstRun } from "./first-run-provider";
import { renderWithClient } from "./test-utils";

const originalFetch = globalThis.fetch;

const seed: TestEventSeed = {
  eventJson: JSON.stringify({ eventName: "checkout.completed", amount: 42.5 }, null, 2),
  descriptorId: "00000000-0000-4000-8000-00000000000a",
  descriptorName: "Checkout",
  keyHash: "descriptor-key-hash",
  requiredSnapshotVersion: "17",
  metric: {
    namespaceId: "00000000-0000-4000-8000-00000000000b",
    definitionId: "00000000-0000-4000-8000-00000000000c",
    metricId: "00000000-0000-4000-8000-00000000000d",
    name: "checkout_amount",
  },
};

function SenderHarness() {
  const firstRun = useFirstRun();
  return (
    <>
      <button type="button" onClick={() => firstRun.openSender(seed)}>Open sender</button>
      <output data-testid="seed-state">{JSON.stringify(firstRun.seed)}</output>
    </>
  );
}

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("the logged-in sender posts one keyless event and preserves its seed while the engine catches up", async () => {
  let requestBody: unknown;
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe("/api/control/test-event");
    requestBody = JSON.parse(String(init?.body));
    return Response.json({ outcome: "not_ready", reason: "engine_snapshot_pending" });
  }) as unknown as typeof fetch;

  const user = userEvent.setup();
  renderWithClient(<SenderHarness />);
  await user.click(screen.getByRole("button", { name: "Open sender" }));

  const textarea = screen.getByLabelText("Test event JSON") as HTMLTextAreaElement;
  await waitFor(() => expect(document.activeElement).toBe(textarea));

  expect(screen.queryByRole("button", { name: "Create an ingestion key" })).toBeNull();
  expect(screen.queryByLabelText("Paste an ingestion key")).toBeNull();
  expect(document.body.textContent).not.toContain("curl");
  expect(document.body.textContent).not.toContain("BAYOU_PUBLIC_INGEST_URL");
  expect(screen.getByText("Technical event")).toBeTruthy();

  const send = screen.getByRole("button", { name: "Send event" });
  expect(send.hasAttribute("disabled")).toBeFalse();
  await user.click(send);

  await waitFor(() => {
    expect(screen.getByRole("status").textContent).toBe(
      "The engine has not loaded the latest metric configuration yet. Wait a moment, then send again.",
    );
  });
  expect(requestBody).toEqual({
    event: { eventName: "checkout.completed", amount: 42.5 },
    requiredSnapshotVersion: "17",
    descriptorId: "00000000-0000-4000-8000-00000000000a",
    target: {
      definitionId: "00000000-0000-4000-8000-00000000000c",
      metricId: "00000000-0000-4000-8000-00000000000d",
    },
  });
  expect(screen.getByTestId("seed-state").textContent).toBe(JSON.stringify(seed));
  expect(textarea.value).toBe(seed.eventJson);
});
