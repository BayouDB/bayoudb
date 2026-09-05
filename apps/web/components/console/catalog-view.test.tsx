import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";

import type { CatalogEntry, CatalogPage, Descriptor } from "@/components/console/api";
import { CatalogView } from "@/components/console/catalog-view";
import { renderWithClient } from "@/components/console/test-utils";

const descriptor: Descriptor = {
  id: "00000000-0000-4000-8000-00000000000a",
  name: "Checkout",
  selectors: [{ path: "eventName" }],
  enabled: true,
  samplingEnabled: true,
  samplingTtlHours: 168,
  revision: 4,
  timestampSource: "wall_clock",
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
  definitions: [],
};

const retainedEntry: CatalogEntry = {
  keyHash: "111",
  keyValues: { eventName: '"first-event"' },
  lastSeenAt: "2026-08-07T05:41:37.000Z",
  expiresAt: "2026-08-14T05:41:37.000Z",
  payloadBytes: 31,
};

const emptyPage: CatalogPage = { entries: [], facets: [], limit: 200, truncated: false };
const retainedPage: CatalogPage = {
  entries: [retainedEntry],
  facets: [{ path: "eventName", values: [{ value: '"first-event"', entries: 1 }] }],
  limit: 200,
  truncated: false,
};

function renderExplorer(initial?: { scope?: "descriptor" | "unmatched"; descriptorId?: string; keyHash?: string }) {
  return renderWithClient(
    <CatalogView
      descriptors={[descriptor]}
      canReadDescriptorCatalog
      canReadUnmatchedCatalog={false}
      initialScope={initial?.scope}
      initialDescriptorId={initial?.descriptorId}
      initialKeyHash={initial?.keyHash}
    />,
  );
}

afterEach(cleanup);

test("discovers the first retained event after an initially empty catalog response", async () => {
  const originalFetch = globalThis.fetch;
  let catalogRequests = 0;
  const fetchMock = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/catalog/111")) {
      return Response.json({
        keyHash: retainedEntry.keyHash,
        keyValues: retainedEntry.keyValues,
        sampledAt: retainedEntry.lastSeenAt,
        expiresAt: retainedEntry.expiresAt,
        payloadBase64: Buffer.from('{"eventName":"first-event"}').toString("base64"),
      });
    }
    catalogRequests += 1;
    return Response.json(catalogRequests === 1 ? emptyPage : retainedPage);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  try {
    renderExplorer();
    expect(await screen.findByText("No retained key combinations")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText("first-event").length).toBeGreaterThan(0), {
      timeout: 2_500,
    });
    expect(catalogRequests).toBeGreaterThanOrEqual(2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not refresh the event catalog while the document is hidden", async () => {
  const originalFetch = globalThis.fetch;
  const originalVisibility = document.visibilityState;
  let catalogRequests = 0;
  const fetchMock = mock(async () => {
    catalogRequests += 1;
    return Response.json(emptyPage);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });

  try {
    renderExplorer();
    expect(await screen.findByText("No retained key combinations")).toBeTruthy();
    const delay = Promise.withResolvers<void>();
    setTimeout(delay.resolve, 1_200);
    await delay.promise;
    expect(catalogRequests).toBe(1);
  } finally {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: originalVisibility,
    });
    globalThis.fetch = originalFetch;
  }
});

test("a validated catalog deep link opens its exact retained sample", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("/catalog/111")) {
      return Response.json({
        keyHash: retainedEntry.keyHash,
        keyValues: retainedEntry.keyValues,
        sampledAt: retainedEntry.lastSeenAt,
        expiresAt: retainedEntry.expiresAt,
        payloadBase64: Buffer.from('{"eventName":"first-event"}').toString("base64"),
      });
    }
    return Response.json(retainedPage);
  }) as unknown as typeof fetch;

  try {
    renderExplorer({ scope: "descriptor", descriptorId: descriptor.id, keyHash: "111" });
    expect(await screen.findByText('"first-event"')).toBeTruthy();
    expect(requested.some((url) => url.endsWith("/catalog/111"))).toBeTrue();
    expect(screen.queryByText("Requested retained sample is unavailable")).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an expired or inaccessible deep-link key stays unavailable without opening another payload", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return Response.json(retainedPage);
  }) as unknown as typeof fetch;

  try {
    renderExplorer({ scope: "descriptor", descriptorId: descriptor.id, keyHash: "expired" });
    expect(await screen.findByText("Requested retained sample is unavailable")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show latest sample" })).toBeTruthy();
    expect(requested.every((url) => !url.endsWith("/catalog/111") && !url.endsWith("/catalog/expired"))).toBeTrue();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
