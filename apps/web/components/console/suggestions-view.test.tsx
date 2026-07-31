import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";

import { SuggestionCard } from "@/components/console/suggestions-view";
import type { SuggestionView } from "@/lib/ui/suggestion-model";

afterEach(cleanup);

const suggestion: SuggestionView = {
  id: "00000000-0000-4000-8000-000000000001",
  kind: "definition",
  scopeKey: "00000000-0000-4000-8000-000000000002",
  descriptorId: "00000000-0000-4000-8000-000000000002",
  proposal: {
    kind: "definition",
    name: "Login latency",
    valuePath: "duration_ms",
    valueType: "numeric",
    labels: [{ name: "platform", path: "platform" }],
  },
  evidenceSampleIds: ["one", "two"],
  evidenceShapeHash: "a".repeat(64),
  evidenceAvailable: true,
  evidenceStatus: "available",
  provider: "openrouter",
  model: "gpt",
  promptVersion: "v1",
  status: "suggested",
  createdAt: "2026-07-30T00:00:00Z",
  acceptedAt: null,
  dismissedAt: null,
};

test("suggestion card discloses draft semantics and grounded evidence", () => {
  render(
    <SuggestionCard suggestion={suggestion} pending={false} onOpen={() => {}} onDismiss={() => {}} />,
  );
  expect(screen.getByRole("button", { name: "Open editable draft" })).toBeTruthy();
  expect(screen.getByText(/Grounded when created in 2 samples/i)).toBeTruthy();
  expect(screen.getByText(/preview evidence is available/i)).toBeTruthy();
  expect(screen.getByText("duration_ms")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Dismiss/i })).toBeTruthy();
});

test("expired evidence is disclosed as unavailable", () => {
  render(
    <SuggestionCard
      suggestion={{ ...suggestion, evidenceAvailable: false, evidenceStatus: "unavailable" }}
      pending={false}
      onOpen={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(screen.getByText(/preview evidence is unavailable/i)).toBeTruthy();
});

test("terminal suggestion cards do not expose authoring transitions", () => {
  render(
    <SuggestionCard
      suggestion={{ ...suggestion, status: "accepted", acceptedAt: "2026-07-30T00:01:00Z" }}
      pending={false}
      onOpen={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(screen.getByText(/Accepted after a normal authoring save/i)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Open editable draft" })).toBeNull();
});

test("write capability gates pending suggestion actions", () => {
  render(
    <SuggestionCard
      suggestion={suggestion}
      pending={false}
      canWrite={false}
      canOpen={false}
      onOpen={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(screen.getByText(/suggestions:write/i)).toBeTruthy();
  const open = screen.getByRole("button", { name: "Open editable draft" }) as HTMLButtonElement;
  expect(open.disabled).toBe(true);
});