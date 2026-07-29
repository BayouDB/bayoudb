import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { SuggestionCard } from "@/components/console/suggestions-view";
import type { SuggestionView } from "@/lib/ui/suggestion-model";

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
  const html = renderToStaticMarkup(
    <SuggestionCard suggestion={suggestion} pending={false} onOpen={() => {}} onDismiss={() => {}} />,
  );
  expect(html).toContain("Open editable draft");
  expect(html).toContain("Grounded when created in 2 samples");
  expect(html).toContain("preview evidence is available");
  expect(html).toContain("duration_ms");
  expect(html).toContain("Dismiss");
});

test("expired evidence is disclosed as unavailable", () => {
  const html = renderToStaticMarkup(
    <SuggestionCard
      suggestion={{ ...suggestion, evidenceAvailable: false, evidenceStatus: "unavailable" }}
      pending={false}
      onOpen={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(html).toContain("preview evidence is unavailable (expired or deleted)");
});

test("terminal suggestion cards do not expose authoring transitions", () => {
  const html = renderToStaticMarkup(
    <SuggestionCard
      suggestion={{ ...suggestion, status: "accepted", acceptedAt: "2026-07-30T00:01:00Z" }}
      pending={false}
      onOpen={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(html).toContain("Accepted after a normal authoring save");
  expect(html).not.toContain("Open editable draft");
});

test("write capability gates pending suggestion actions", () => {
  const html = renderToStaticMarkup(
    <SuggestionCard
      suggestion={suggestion}
      pending={false}
      canWrite={false}
      canOpen={false}
      onOpen={() => {}}
      onDismiss={() => {}}
    />,
  );
  expect(html).toContain("suggestions:write");
  expect(html).toContain("disabled");
});
