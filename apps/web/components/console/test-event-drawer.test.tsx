import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { TestEventSeed } from "./first-run-provider";
import { useFirstRun } from "./first-run-provider";
import { renderWithClient } from "./test-utils";
import { testEventTrace } from "./test-event-drawer";
import type { TestEventResult } from "@/lib/ui/first-run";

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
  equation: {
    namespaceId: "00000000-0000-4000-8000-00000000000b",
    definitionId: "00000000-0000-4000-8000-00000000000e",
    name: "checkout_rate",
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

function reportReceipt(
  target: NonNullable<Extract<TestEventResult, { outcome: "report" }>['report']['diagnostics']['target']>,
  targetSample?: NonNullable<Extract<TestEventResult, { outcome: "report" }>['report']['diagnostics']['target_sample']>,
): TestEventResult {
  return {
    outcome: "report",
    upstreamStatus: 200,
    report: {
      accepted: 1,
      rejected: [],
      rows: target.rows_planned,
      groups: [],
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
        array_item_candidates: target.array_item_candidates,
        array_items_missed: target.array_items_missed,
        array_items_failed: target.array_items_failed,
        rows_emitted: target.rows_planned,
        empty_arrays: 0,
        extraction_failures: {},
        planned_sample_count: targetSample?.outcome === "planned" ? 1 : 0,
        planned_samples: [],
        planned_samples_truncated: false,
        target,
        target_sample: targetSample,
      },
    },
  };
}

const plannedTarget = {
  outcome: "row_planned" as const,
  rows_planned: 2,
  rows_committed: 1,
  rows_buffered: 1,
  rows_failed: 0,
  rows_unwritable: 0,
  array_item_candidates: 2,
  array_items_missed: 0,
  array_items_failed: 0,
};

test("the four-boundary trace distinguishes preflight and rejection", () => {
  const pending = testEventTrace({ outcome: "not_ready", reason: "engine_snapshot_pending" });
  expect(pending.map(({ label }) => label)).toEqual(["Accepted", "Matched", "Extracted", "Stored / retained"]);
  expect(pending[0]!.tone).toBe("warn");
  expect(pending[0]!.text).toMatch(/engine snapshot/);

  const rejected = testEventTrace({ outcome: "rejected", upstreamStatus: 422, code: "bad_event", message: "invalid event" });
  expect(rejected[0]).toMatchObject({ tone: "danger", text: "Rejected: invalid event" });
  expect(rejected.slice(1).every(({ tone }) => tone === "off")).toBeTrue();
});

test("the trace reports target outcomes and real storage counters without inventing rows", () => {
  const outcomes = ["not_loaded", "not_candidate", "filter_skipped", "filter_failed", "extraction_missed", "extraction_failed", "row_planned"] as const;
  for (const outcome of outcomes) {
    const trace = testEventTrace(reportReceipt({ ...plannedTarget, outcome, rows_planned: outcome === "row_planned" ? 2 : 0 }));
    expect(trace[2]!.text).toContain(outcome.replaceAll("_", " "));
  }
  const trace = testEventTrace(reportReceipt(plannedTarget));
  expect(trace[3]!.text).toBe("1 committed · 1 buffered · not retained");
});

test("retention remains planned until catalog confirmation supplies the same key", () => {
  const receipt = reportReceipt(plannedTarget, { outcome: "planned", key_hash: "retained-key" });
  expect(testEventTrace(receipt)[3]!.text).toContain("retained sample planned");
  expect(testEventTrace(receipt, "retained-key")[3]!.tone).toBe("ok");
  expect(testEventTrace(receipt, "retained-key")[3]!.text).toMatch(/retained sample confirmed/);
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
  expect(screen.getByRole("link", { name: "Open descriptor" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open metric" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open equation" })).toBeTruthy();
  expect(screen.getByLabelText("Test event JSON")).toBe(textarea);
  expect(textarea.isConnected).toBeTrue();
});
