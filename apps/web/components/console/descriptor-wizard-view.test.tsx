import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";
import type { Descriptor } from "./api";

const navigation = { replace: [] as string[], refreshed: 0 };
mock.module("next/navigation", () => ({ useRouter: () => ({ replace: (href: string) => navigation.replace.push(href), refresh: () => { navigation.refreshed += 1; } }) }));
const { DescriptorWizardView } = await import("./descriptor-wizard-view");
const { useFirstRun } = await import("./first-run-provider");
const { renderWithClient } = await import("./test-utils");
const originalFetch = globalThis.fetch;
beforeEach(() => { navigation.replace = []; navigation.refreshed = 0; });
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });
const descriptor: Descriptor = {
  id: "00000000-0000-4000-8000-00000000000a", name: "Checkout",
  selectors: [{ path: "eventName", expected: { type: "string", value: "checkout" } }],
  enabled: true, revision: 4, timestampSource: "field", timestampPath: "payload.timestamp",
  timestampEncoding: "epoch_millis", timestampFailurePolicy: "reject_output", definitions: [],
};
function renderEditor(overrides: Partial<Descriptor> = {}, canWrite = true) {
  return renderWithClient(<DescriptorWizardView mode="edit" initialDescriptor={{ ...descriptor, ...overrides }} canRead canWrite={canWrite} canReadSamples={false} />);
}
function renderCreator(canReadSamples = false) {
  return renderWithClient(<DescriptorWizardView mode="create" canRead canWrite canReadSamples={canReadSamples} />);
}
async function addKey(user: UserEvent, path: string) {
  await user.type(screen.getByLabelText("Index field path"), path);
  await user.click(screen.getByRole("button", { name: "Add field" }));
}
async function paste(user: UserEvent, json: string) {
  await user.click(screen.getByRole("button", { name: "Paste JSON" }));
  fireEvent.change(screen.getByLabelText("Example JSON"), { target: { value: json } });
  await user.click(screen.getByRole("button", { name: "Add examples" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}
function recordSaves() {
  const saved: Record<string, unknown>[] = [];
  globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    saved.push(JSON.parse(String(init?.body)));
    return Response.json({ value: { descriptorId: descriptor.id, revision: 5 }, snapshotVersion: "9" });
  }) as unknown as typeof fetch;
  return saved;
}

test("starts with shared fields, performs no sample reads, and saves without examples", async () => {
  const user = userEvent.setup(); const saved = recordSaves(); renderCreator(true);
  expect(screen.getByRole("heading", { name: "What identifies this family of events?" })).toBeTruthy();
  expect(saved).toHaveLength(0);
  await user.type(screen.getByLabelText("Descriptor name"), "Application events");
  await addKey(user, "appName"); await addKey(user, "eventName");
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByText("Not tested against examples")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Create descriptor" }));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toEqual({ archiveRetentionHours: null, name: "Application events", selectors: [{ path: "appName" }, { path: "eventName" }], timestampSource: { kind: "wallClock" } });
  expect(navigation.replace).toEqual([`/descriptors/${descriptor.id}?created=ok`]);
});

test("pasted cases never infer fields or advance the wizard and mismatches do not block saving", async () => {
  const user = userEvent.setup(); const saved = recordSaves(); renderCreator();
  await user.type(screen.getByLabelText("Descriptor name"), "Apps");
  await addKey(user, "appName"); await addKey(user, "eventName");
  await paste(user, '[{"appName":"web","eventName":"checkout","timestamp":5},{"appName":"mobile","eventName":"login"},{"other":true}]');
  expect(screen.getByRole("heading", { name: "What identifies this family of events?" })).toBeTruthy();
  expect(screen.getByText("2 match · 1 do not match · 3 examples")).toBeTruthy();
  expect(screen.queryByLabelText("Example payload")).toBeNull();
  expect(screen.queryByRole("button", { name: "Remove index field timestamp" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Continue" }));
  await user.click(screen.getByRole("button", { name: "Create descriptor" }));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]?.timestampSource).toEqual({ kind: "wallClock" });
});

test("a new sent event is an explicit, dismissible offer and does not change a reviewed draft", async () => {
  const user = userEvent.setup(); const saved = recordSaves();
  function Sender() { const journey = useFirstRun(); return <button onClick={() => journey.offerExample('{"eventName":"refund","newField":true}')}>Simulate accepted event</button>; }
  renderWithClient(<><Sender /><DescriptorWizardView mode="edit" initialDescriptor={descriptor} canRead canWrite canReadSamples={false} /></>);
  await user.click(screen.getByRole("button", { name: "Continue" }));
  await user.click(screen.getByRole("button", { name: "Simulate accepted event" }));
  expect(screen.getByRole("heading", { name: "Review and save this descriptor" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: /1 Define/ }));
  expect(screen.getByText("A sent test event is available.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByText("A sent test event is available.")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Simulate accepted event" }));
  await user.click(screen.getByRole("button", { name: "Add to examples" }));
  expect(screen.getByText("0 match · 1 do not match · 1 example")).toBeTruthy();
  expect((screen.getByLabelText("Expected string for selector 1") as HTMLInputElement).value).toBe("checkout");
  await user.click(screen.getByRole("button", { name: "Continue" }));
  await user.click(screen.getByRole("button", { name: "Save descriptor" }));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toMatchObject({ selectors: descriptor.selectors, revision: 4, timestampSource: { kind: "field", path: "payload.timestamp", encoding: "epochMillis", onFailure: "rejectOutput" } });
});

test("catalog deep links require explicit payload selection", async () => {
  const user = userEvent.setup(); const calls: string[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL) => { calls.push(String(input)); return Response.json({ oversized: {} }); }) as unknown as typeof fetch;
  renderWithClient(<DescriptorWizardView mode="create" initialKeyHash="123" canRead canWrite canReadSamples />);
  expect(calls).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Add catalog example" }));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(await screen.findByText(/This retained example is too large/)).toBeTruthy();
  await user.type(screen.getByLabelText("Descriptor name"), "Apps"); await addKey(user, "appName");
  expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBeFalse();
});

test("timestamp policy rehydrates, preserves a field draft when toggled, and validates missing paths", async () => {
  const user = userEvent.setup(); renderEditor();
  await user.click(screen.getByRole("button", { name: "Change time" }));
  expect((screen.getByLabelText("Timestamp event path") as HTMLInputElement).value).toBe("payload.timestamp");
  await user.type(screen.getByLabelText("Timestamp event path"), "X");
  await user.click(screen.getByRole("button", { name: "Arrival time" }));
  expect(screen.queryByLabelText("Timestamp event path")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Event field" }));
  expect((screen.getByLabelText("Timestamp event path") as HTMLInputElement).value).toBe("payload.timestampX");
  await user.clear(screen.getByLabelText("Timestamp event path"));
  expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBeTrue();
});

test("examples preserve duplicate typed conditions and ordered keys", async () => {
  const user = userEvent.setup(); const saved = recordSaves();
  const selectors = [{ path: "eventName", expected: { type: "string" as const, value: "checkout" } }, { path: "eventName" }, { path: "attempt", expected: { type: "number" as const, value: "9007199254740993" } }];
  renderEditor({ selectors });
  await paste(user, '{"eventName":"refund","attempt":9007199254740992}');
  await user.click(screen.getByRole("button", { name: "Continue" }));
  await user.click(screen.getByRole("button", { name: "Save descriptor" }));
  await waitFor(() => expect(saved).toHaveLength(1)); expect(saved[0]?.selectors).toEqual(selectors);
});

test("read-only descriptor controls cannot change identity and creation notices are consumed once", async () => {
  const user = userEvent.setup(); renderEditor({}, false);
  expect(screen.getByLabelText("Descriptor name").hasAttribute("disabled")).toBeTrue();
  expect(screen.getByRole("button", { name: "Add exact condition" }).hasAttribute("disabled")).toBeTrue();
  await user.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.queryByRole("button", { name: "Save descriptor" })).toBeNull();
  cleanup();
  renderWithClient(<DescriptorWizardView mode="edit" initialDescriptor={descriptor} initialNotice={{ tone: "ok", text: "Descriptor created and active." }} canRead canWrite canReadSamples={false} />);
  expect(screen.getAllByText("Descriptor created and active.").length).toBeGreaterThan(0);
  await waitFor(() => expect(navigation.replace).toEqual([`/descriptors/${descriptor.id}`]));
});
