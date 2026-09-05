import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { IngestionKey } from "@/components/console/api";

mock.module("next/navigation", () => ({
  useRouter: () => ({ refresh: () => {} }),
}));

const { IngestionKeysView } = await import("./ingestion-keys-view");
const { renderWithClient } = await import("./test-utils");

afterEach(cleanup);

test("creates a key in a protected one-time reveal dialog and copies it", async () => {
  const user = userEvent.setup();
  const apiKey = "byu_one-time-secret";
  const created: IngestionKey = {
    id: "00000000-0000-4000-8000-000000000001",
    name: "Production checkout",
    keyPrefix: "byu_one-ti",
    createdAt: "2026-08-25T00:00:00Z",
    revokedAt: null,
  };
  const fetchMock = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      return Response.json({
        value: { id: created.id, name: created.name, keyPrefix: created.keyPrefix, apiKey },
        snapshotVersion: "2",
      });
    }
    return Response.json({ ingestionKeys: [created] });
  });
  const copiedValues: string[] = [];
  const writeText = mock(async (text: string) => { copiedValues.push(text); });
  const originalFetch = globalThis.fetch;
  const originalClipboard = navigator.clipboard;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  try {
    renderWithClient(
      <IngestionKeysView
        initialKeys={[]}
        ingestUrl="http://127.0.0.1:8080/ingest"
        canRead
        canWrite
      />,
    );

    await user.click(screen.getByRole("button", { name: "Create key" }));
    await user.type(screen.getByRole("textbox", { name: "Key name" }), created.name);
    await user.click(within(screen.getByRole("dialog", { name: "Create ingestion key" })).getByRole("button", { name: "Create key" }));

    const reveal = await screen.findByRole("dialog", { name: "Save your ingestion key" });
    expect(screen.queryByText("Copy this key now")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Ingestion key" })).toHaveProperty("value", apiKey);

    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Save your ingestion key" })).toBe(reveal);

    await user.click(screen.getByRole("button", { name: "Copy ingestion key" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(apiKey));
    expect(copiedValues).toEqual([apiKey]);
    expect(screen.getByRole("button", { name: "Copy ingestion key" }).textContent).toContain("Copied");

    await user.click(screen.getByRole("button", { name: "I've saved the key" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
  }
});
