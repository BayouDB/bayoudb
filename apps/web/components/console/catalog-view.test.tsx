import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { Descriptor } from "./api";
import type { CatalogExplorerEntry, CatalogExplorerPage } from "@/lib/catalog/explorer-contract";
import { CatalogView } from "./catalog-view";
import { renderWithClient } from "./test-utils";
const descriptor: Descriptor = { id: "00000000-0000-4000-8000-00000000000a", name: "Checkout", selectors: [{ path: "eventName" }], enabled: true, revision: 4, timestampSource: "wall_clock", timestampPath: null, timestampEncoding: null, timestampFailurePolicy: null, definitions: [] };
const entry: CatalogExplorerEntry = { kind: "descriptor", scopeId: descriptor.id, sourceName: descriptor.name, keyHash: "111", keys: [{ path: "eventName", value: '"checkout"' }], keyCount: 1, lastSeenAt: "2026-08-07T05:41:37.000Z" };
const empty: CatalogExplorerPage = { entries: [], nextCursor: null };
const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });
function render(key?: string) { return renderWithClient(<CatalogView descriptors={[descriptor]} canReadDescriptorCatalog canReadUnmatchedCatalog initialScope="descriptor" initialDescriptorId={descriptor.id} initialKeyHash={key} />); }
function payload() { return Response.json({ keyHash: "111", keyValues: { eventName: '"checkout"' }, sampledAt: entry.lastSeenAt, expiresAt: "2026-08-14T05:41:37.000Z", payloadBase64: Buffer.from('{"eventName":"checkout"}').toString("base64") }); }

test("an explicit descriptor scope loads payloads only after selecting an event", async () => {
  const requests: { url: string; body?: string }[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), body: init?.body as string });
    return String(input).endsWith("/111") ? payload() : Response.json({ entries: [entry], nextCursor: null });
  }) as unknown as typeof fetch;
  render();
  const row = await screen.findByRole("row", { name: /checkout.*eventName/ });
  expect(JSON.parse(requests[0]!.body!)).toEqual({ scope: "descriptor", descriptorId: descriptor.id, search: "" });
  expect(requests).toHaveLength(1);
  expect(screen.queryByText("111")).toBeNull();
  fireEvent.keyDown(row, { key: "Enter" });
  expect(await screen.findByLabelText("Search fields")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Measure eventName" })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Payload" }));
  expect(await screen.findByLabelText("Retained event payload")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Edit matching rules" })).toBeNull();
  expect(screen.queryByText("111")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Identity & retention" }));
  expect(await screen.findByText("111")).toBeTruthy();
});

test("without descriptors the catalog opens on accessible unclaimed samples", async () => {
  const requests: Record<string, unknown>[] = [];
  globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(JSON.parse(init?.body as string));
    return Response.json(empty);
  }) as unknown as typeof fetch;
  renderWithClient(<CatalogView descriptors={[]} canReadDescriptorCatalog canReadUnmatchedCatalog />);
  await screen.findByText("No retained events");
  expect(requests).toEqual([{ scope: "unmatched", search: "" }]);
});

test("server search resets pagination and empty results keep search usable", async () => {
  const requests: Record<string, unknown>[] = [];
  globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(init?.body as string); requests.push(request);
    if (request.search) return Response.json(empty);
    return Response.json(request.cursor ? { entries: [{ ...entry, keyHash: "222", keys: [{ path: "eventName", value: '"refund"' }] }], nextCursor: null } : { entries: [entry], nextCursor: "page-two" });
  }) as unknown as typeof fetch;
  render();
  await screen.findByText("checkout");
  fireEvent.click(screen.getByRole("button", { name: "Next" }));
  await screen.findByText("refund");
  expect(requests.at(-1)?.cursor).toBe("page-two");
  fireEvent.change(screen.getByRole("textbox", { name: "Search events" }), { target: { value: "missing" } });
  expect(await screen.findByText("No events match your search")).toBeTruthy();
  expect(requests.at(-1)).toEqual({ scope: "descriptor", descriptorId: descriptor.id, search: "missing" });
  expect(screen.getByRole("textbox", { name: "Search events" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Previous" }).hasAttribute("disabled")).toBeTrue();
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  await screen.findByText("checkout");
});

test("a deep link fetches the exact payload even beyond the current page", async () => {
  const urls: string[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL) => { urls.push(String(input)); return String(input).endsWith("/111") ? payload() : Response.json(empty); }) as unknown as typeof fetch;
  render("111");
  expect(await screen.findByLabelText("Search fields")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Measure eventName" })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Payload" }));
  expect(await screen.findByLabelText("Retained event payload")).toBeTruthy();
  expect(urls.some(url => url.endsWith("/catalog/111"))).toBeTrue();
});

test("invalid and expired deep links do not silently select another event", async () => {
  const urls: string[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL) => { urls.push(String(input)); return Response.json({ entries: [entry], nextCursor: null }); }) as unknown as typeof fetch;
  render("invalid");
  expect(await screen.findByText("Requested retained sample is unavailable")).toBeTruthy();
  await waitFor(() => expect(urls).toHaveLength(1));
  expect(urls[0]).toBe("/api/control/sampling/explore");
});

test("changing scope clears the selected payload and uses server scope filtering", async () => {
  const requests: Record<string, unknown>[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => { if (String(input).endsWith("/111")) return payload(); requests.push(JSON.parse(init?.body as string)); return Response.json({ entries: [entry], nextCursor: null }); }) as unknown as typeof fetch;
  render("111");
  await screen.findByLabelText("Search fields");
  fireEvent.click(screen.getByRole("button", { name: "Unclaimed" }));
  await waitFor(() => expect(requests.at(-1)).toEqual({ scope: "unmatched", search: "" }));
  expect(screen.queryByLabelText("Search fields")).toBeNull();
});
