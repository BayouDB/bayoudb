import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";

import type { Descriptor } from "@/components/console/api";

mock.module("next/navigation", () => ({ useRouter: () => ({ push: () => {}, refresh: () => {} }) }));

// `mock.module` must be registered before the component graph is imported, so
// these two are loaded dynamically on purpose; a static import would be hoisted
// above the mock and pull in the real `next/navigation`.
const { DescriptorWizardView } = await import("@/components/console/descriptor-wizard-view");
const { renderWithClient } = await import("@/components/console/test-utils");

afterEach(cleanup);

const descriptor: Descriptor = {
  id: "00000000-0000-4000-8000-00000000000a",
  name: "Checkout",
  selectors: [{ path: "eventName", expected: { type: "string", value: "checkout" } }],
  enabled: true,
  samplingEnabled: false,
  samplingTtlHours: 168,
  revision: 4,
  timestampSource: "field",
  timestampPath: "payload.timestamp",
  timestampEncoding: "epoch_millis",
  timestampFailurePolicy: "reject_output",
  definitions: [],
};

function renderEditor(overrides: Partial<Descriptor> = {}) {
  return renderWithClient(
    <DescriptorWizardView
      mode="edit"
      initialDescriptor={{ ...descriptor, ...overrides }}
      canRead
      canWrite
      canReadSamples={false}
      canWriteSampling
      canReadSuggestions={false}
      canWriteSuggestions={false}
      canWriteAi={false}
    />,
  );
}

/** Jump to the Timestamp step through the wizard rail. */
async function openTimestampStep(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: /timestamp/i }));
}

test("a new descriptor starts on arrival time", async () => {
  const user = userEvent.setup();
  renderWithClient(
    <DescriptorWizardView
      mode="create"
      canRead
      canWrite
      canReadSamples={false}
      canWriteSampling
      canReadSuggestions={false}
      canWriteSuggestions={false}
      canWriteAi={false}
    />,
  );

  // Source and Identity gate the rail, so satisfy both before navigating.
  await user.click(screen.getByText("Advanced: fallback event JSON"));
  await user.type(screen.getByLabelText("Fallback event JSON"), '{{"eventName":"checkout"}');
  await user.click(screen.getByRole("button", { name: /identity/i }));
  await user.type(screen.getByLabelText("Descriptor name"), "Checkout");
  const modes = await screen.findByRole("group", { name: "Selector mode for eventName" });
  await user.click(within(modes).getByRole("button", { name: "Key" }));
  await openTimestampStep(user);

  // Preselected rather than absent: the request always carries a complete
  // policy, so a descriptor can never be created without stating its default.
  expect(screen.getByRole("button", { name: "Arrival time" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByLabelText("Timestamp event path")).toBeNull();
});

test("edit mode rehydrates the saved field default", async () => {
  const user = userEvent.setup();
  renderEditor();
  await openTimestampStep(user);

  const path = screen.getByLabelText("Timestamp event path") as HTMLInputElement;
  expect(path.value).toBe("payload.timestamp");
  expect(screen.getByRole("button", { name: "Event field" }).getAttribute("aria-pressed")).toBe("true");
});

test("switching to a field default blocks the rail until a path is given", async () => {
  const user = userEvent.setup();
  renderEditor({
    timestampSource: "wall_clock",
    timestampPath: null,
    timestampEncoding: null,
    timestampFailurePolicy: null,
  });
  await openTimestampStep(user);

  // Field mode opens with an empty path, while its encoding and failure policy
  // are always populated, so the path is the one thing that can be missing.
  await user.click(screen.getByRole("button", { name: "Event field" }));
  expect(screen.getByLabelText("Timestamp encoding")).toBeTruthy();
  expect(screen.getByLabelText("On parse failure")).toBeTruthy();
  await waitFor(() => {
    expect(screen.getByRole("button", { name: /review/i }).hasAttribute("disabled")).toBeTrue();
  });
});

test("PATCH sends the nested timestamp source", async () => {
  const user = userEvent.setup();
  const originalFetch = globalThis.fetch;
  const saved: unknown[] = [];
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH" && String(input).includes("/api/control/descriptors/")) {
      saved.push(JSON.parse(String(init.body)));
      return Response.json({ value: { descriptorId: descriptor.id, revision: 5 }, snapshotVersion: "9" });
    }
    return Response.json({ entries: [], facets: [], limit: 200, truncated: false });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    renderEditor();
    await user.click(screen.getByRole("button", { name: /review/i }));
    await user.click(screen.getByRole("button", { name: /save descriptor/i }));

    await waitFor(() => expect(saved.length).toBeGreaterThan(0));
    expect(saved[0]).toMatchObject({
      timestampSource: {
        kind: "field",
        path: "payload.timestamp",
        encoding: "epochMillis",
        onFailure: "rejectOutput",
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
