import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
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
  expect(screen.queryByText("Technical event")).toBeNull();
  expect(document.querySelector('[aria-hidden="true"] .text-syntax-key')).toBeTruthy();
  expect(screen.getByRole("status", { name: "Valid JSON object" })).toBeTruthy();

  const send = screen.getByRole("button", { name: "Send event" });
  expect(send.hasAttribute("disabled")).toBeFalse();
  await user.click(send);
  await waitFor(() => expect(screen.getByText("Engine update still pending")).toBeTruthy());
  expect(screen.getByText("Engine update still pending").parentElement?.textContent).toBe(
    "Engine update still pendingWait a moment for the latest metric configuration, then send this event again.",
  );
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

test("colors and formats the editable JSON payload", async () => {
  const user = userEvent.setup();
  renderWithClient(<SenderHarness />);
  await user.click(screen.getByRole("button", { name: "Open sender" }));

  const textarea = screen.getByLabelText("Test event JSON") as HTMLTextAreaElement;
  expect(document.querySelector('[aria-hidden="true"] .text-syntax-key')).toBeTruthy();
  fireEvent.change(textarea, { target: { value: '{"eventName":' } });
  expect(screen.getByRole("status", { name: "Invalid JSON object" })).toBeTruthy();

  fireEvent.change(textarea, { target: { value: '{"eventName":"edited","amount":42.5}' } });
  fireEvent.blur(textarea);

  await waitFor(() => expect(textarea.value).toBe('{\n  "eventName": "edited",\n  "amount": 42.5\n}'));
  expect(screen.getByRole("status", { name: "Valid JSON object" })).toBeTruthy();
});

test("keeps the open sender stable and foregrounds a successful receipt", async () => {
  globalThis.fetch = mock(async () => Response.json({
    outcome: "report",
    upstreamStatus: 200,
    report: {
      accepted: 1,
      rejected: [],
      rows: 1,
      groups: [{ committed: true, buffered: false, row_count: 1 }],
      diagnostics: {
        snapshot_version: "17",
        events_with_descriptor_match: 1,
        descriptor_matches: 1,
        candidate_evaluations: 1,
        filter_passed: 1,
        filter_skipped: 0,
        filter_failed: 0,
        source_missed: 0,
        value_misses: 0,
        array_item_candidates: 0,
        array_items_missed: 0,
        array_items_failed: 0,
        rows_emitted: 1,
        empty_arrays: 0,
        extraction_failures: {},
        planned_sample_count: 0,
        planned_samples: [],
        planned_samples_truncated: false,
        target: {
          outcome: "row_planned",
          rows_planned: 1,
          rows_committed: 1,
          rows_buffered: 0,
          rows_failed: 0,
          rows_unwritable: 0,
          array_item_candidates: 0,
          array_items_missed: 0,
          array_items_failed: 0,
        },
      },
    },
  })) as unknown as typeof fetch;

  const user = userEvent.setup();
  renderWithClient(<SenderHarness />);
  await user.click(screen.getByRole("button", { name: "Open sender" }));
  const textarea = screen.getByLabelText("Test event JSON") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "{\"eventName\":\"edited\"}" } });
  await user.click(screen.getByRole("button", { name: "Send event" }));

  await waitFor(() => expect(screen.getByText("Test event accepted")).toBeTruthy());
  expect(screen.getByText("Test event accepted").parentElement?.textContent).toBe("Test event accepted1 event accepted · 1 target row committed");
  expect(screen.getByLabelText("Test event JSON")).toBe(textarea);
  expect(textarea.isConnected).toBeTrue();
});
