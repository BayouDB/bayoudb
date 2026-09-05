import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";

import type { CatalogEntry, CatalogPage, Descriptor } from "@/components/console/api";

const navigation = {
  push: [] as string[],
  replace: [] as string[],
  refreshed: 0,
};

mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => navigation.push.push(href),
    replace: (href: string) => navigation.replace.push(href),
    refresh: () => { navigation.refreshed += 1; },
  }),
}));

// `mock.module` must be registered before the component graph is imported, so
// these two are loaded dynamically on purpose; a static import would be hoisted
// above the mock and pull in the real `next/navigation`.
const { DescriptorWizardView, descriptorExampleMatch } = await import("@/components/console/descriptor-wizard-view");
const { renderWithClient } = await import("@/components/console/test-utils");

beforeEach(() => {
  navigation.push = [];
  navigation.replace = [];
  navigation.refreshed = 0;
});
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

function renderCreator(canReadSamples = false) {
  return renderWithClient(
    <DescriptorWizardView
      mode="create"
      canRead
      canWrite
      canReadSamples={canReadSamples}
      canWriteSampling
      canReadSuggestions={false}
      canWriteSuggestions={false}
      canWriteAi={false}
    />,
  );
}

function entry(keyHash: string, keyValues: Record<string, string>): CatalogEntry {
  return {
    keyHash,
    keyValues,
    lastSeenAt: "2026-01-02T03:04:05.000Z",
    expiresAt: "2026-01-09T03:04:05.000Z",
    payloadBytes: 64,
  };
}

/**
 * Serve one catalog page and one payload per key hash, so a test can describe
 * the operator's world as data instead of as a fetch script.
 */
function serveCatalog(
  page: CatalogPage,
  payloads: Record<string, unknown>,
  onRequest?: (input: string, init?: RequestInit) => Response | undefined,
) {
  const original = globalThis.fetch;
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const custom = onRequest?.(url, init);
    if (custom) return custom;
    const match = /\/catalog\/(\d+)$/.exec(url);
    if (match) {
      const payload = payloads[match[1]!];
      if (payload === undefined) {
        return Response.json({ oversized: { keyHash: match[1]!, encodedBytes: 9_000_000 } });
      }
      return Response.json({
        keyHash: match[1]!,
        keyValues: {},
        sampledAt: page.entries[0]!.lastSeenAt,
        expiresAt: page.entries[0]!.expiresAt,
        payloadBase64: Buffer.from(JSON.stringify(payload)).toString("base64"),
      });
    }
    return Response.json(page);
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return () => { globalThis.fetch = original; };
}

/** Type example JSON when nothing is sampled. */
async function useFallbackExample(user: UserEvent, json: string) {
  await user.click(screen.getByText("Paste example JSON"));
  await user.type(screen.getByLabelText("Fallback event JSON"), json);
  await user.click(screen.getByRole("button", { name: "Continue" }));
}

async function chooseIdentityRule(user: UserEvent, path: string, option: RegExp) {
  await user.click(await screen.findByLabelText(`Identity rule for ${path}`));
  await user.click(await screen.findByRole("option", { name: option }));
}

async function openTimestampStep(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "Time" }));
}

async function openSamplesStep(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "Samples" }));
}

async function openReview(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "Continue" }));
}

test("selected-event matching preserves exact scalar types", () => {
  expect(descriptorExampleMatch('{"attempt":3}', [
    { path: "attempt", expected: { type: "number", value: "3" } },
  ])).toEqual({ kind: "match" });
  expect(descriptorExampleMatch('{"attempt":"3"}', [
    { path: "attempt", expected: { type: "number", value: "3" } },
  ])).toMatchObject({ kind: "miss", path: "attempt" });
});

test("selected-event matching reports missing paths and invalid drafts truthfully", () => {
  expect(descriptorExampleMatch('{"eventName":"checkout"}', [
    { path: "tenant" },
    { path: "tenant" },
  ])).toMatchObject({ kind: "miss", path: "tenant" });
  expect(descriptorExampleMatch('{"eventName":"checkout"}', [])).toEqual({
    kind: "invalid",
    message: "Add at least one recognition field.",
  });
});

test("a new descriptor starts on arrival time", async () => {
  const user = userEvent.setup();
  renderCreator();

  await useFallbackExample(user, '{{"eventName":"checkout"}');
  await user.type(screen.getByLabelText("Descriptor name"), "Checkout");
  await chooseIdentityRule(user, "eventName", /Accept any value/);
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

test("switching to a field default blocks saving until a path is given", async () => {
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
    expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBeTrue();
  });
});

test("comparing timestamp policies preserves the event-field draft", async () => {
  const user = userEvent.setup();
  renderEditor();
  await openTimestampStep(user);

  await user.type(screen.getByLabelText("Timestamp event path"), "X");
  await user.click(screen.getByRole("button", { name: "Arrival time" }));
  expect(screen.queryByLabelText("Timestamp event path")).toBeNull();

  await user.click(screen.getByRole("button", { name: "Event field" }));
  const restored = screen.getByLabelText("Timestamp event path") as HTMLInputElement;
  expect(restored.value).toBe("payload.timestampX");
});

test("PATCH sends the nested timestamp source", async () => {
  const user = userEvent.setup();
  const saved: unknown[] = [];
  const restore = serveCatalog(
    { entries: [], facets: [], limit: 200, truncated: false },
    {},
    (url, init) => {
      if (init?.method === "PATCH" && url.includes("/api/control/descriptors/")) {
        saved.push(JSON.parse(String(init.body)));
        return Response.json({ value: { descriptorId: descriptor.id, revision: 5 }, snapshotVersion: "9" });
      }
      return undefined;
    },
  );
  try {
    renderEditor();
    await openReview(user);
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
    restore();
  }
});

test("one retained example needs no facets, no table, and no key hash", async () => {
  const restore = serveCatalog(
    {
      entries: [entry("111", { eventName: '"checkout"' })],
      facets: [{ path: "eventName", values: [{ value: '"checkout"', entries: 1 }] }],
      limit: 200,
      truncated: false,
    },
    { 111: { eventName: "checkout", ok: true } },
  );
  try {
    renderCreator(true);
    expect(await screen.findByText("Example event selected")).toBeTruthy();
    expect(screen.queryByText("Filter event shapes")).toBeNull();
    expect(screen.queryByRole("table", { name: "Key combinations" })).toBeNull();
    expect(screen.queryByText(/111/)).toBeNull();
  } finally {
    restore();
  }
});

test("several examples disclose filters, count them, clear them, and hide the hash", async () => {
  const user = userEvent.setup();
  const restore = serveCatalog(
    {
      entries: [
        entry("111", { eventName: '"checkout"' }),
        entry("222", { eventName: '"refund"' }),
      ],
      facets: [{
        path: "eventName",
        values: [{ value: '"checkout"', entries: 1 }, { value: '"refund"', entries: 1 }],
      }],
      limit: 200,
      truncated: false,
    },
    { 111: { eventName: "checkout" }, 222: { eventName: "refund" } },
  );
  try {
    renderCreator(true);
    // The facet noise starts folded away; the example itself is the question.
    const disclosure = await screen.findByText("Filter event shapes");
    expect(screen.queryByRole("group", { name: "eventName" })).toBeNull();

    await user.click(disclosure);
    await user.click(within(await screen.findByRole("group", { name: "eventName" }))
      .getByRole("button", { name: /refund/ }));
    expect(await screen.findByText("1 filter active")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(screen.queryByText("1 filter active")).toBeNull());

    // The catalog's diagnostic hash is internal identity, not operator content.
    expect(screen.queryByText(/^key 111/)).toBeNull();
    expect(await screen.findByText(/eventName=checkout · Last seen/)).toBeTruthy();
  } finally {
    restore();
  }
});

test("an oversized example blocks creation and opens the fallback", async () => {
  const restore = serveCatalog(
    { entries: [entry("111", { eventName: '"checkout"' })], facets: [], limit: 200, truncated: false },
    {},
  );
  try {
    renderCreator(true);
    expect(await screen.findByText("This example is too large to use.")).toBeTruthy();
    expect(screen.getByLabelText("Fallback event JSON")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBeTrue();
    });
  } finally {
    restore();
  }
});

test("the identity rule offers exactly the three plain-language choices", async () => {
  const user = userEvent.setup();
  renderCreator();
  await useFallbackExample(user, '{{"eventName":"checkout","retries":3}');

  await user.click(await screen.findByLabelText("Identity rule for eventName"));
  const options = await screen.findAllByRole("option");
  expect(options.map((option) => option.textContent?.split("Setup")[0])).toBeTruthy();
  expect(screen.getByRole("option", { name: /^Ignore this field/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /^Accept any value/ })).toBeTruthy();
  // Tagged: a string sample quotes, a number sample does not.
  expect(screen.getByRole("option", { name: /^Require "checkout"/ })).toBeTruthy();
  expect(options).toHaveLength(3);
  expect(screen.queryByRole("option", { name: /Key|Match/ })).toBeNull();

  await user.keyboard("{Escape}");
  await user.click(await screen.findByLabelText("Identity rule for retries"));
  expect(await screen.findByRole("option", { name: /^Require 3/ })).toBeTruthy();
});

test("the summary states the descriptor as one conjunction in stored order", async () => {
  const user = userEvent.setup();
  renderCreator();
  await useFallbackExample(user, '{{"eventName":"checkout","tenant":"acme"}');

  // Clicked out of payload order; the stored order still follows the payload.
  await chooseIdentityRule(user, "tenant", /^Accept any value/);
  await chooseIdentityRule(user, "eventName", /^Require "checkout"/);

  expect((await screen.findAllByText(
    'Matches when eventName is exactly "checkout" and tenant is present with any scalar value. Catalog examples are grouped by tenant.',
  )).length).toBeGreaterThan(0);
});

test("guided order follows the payload whichever order fields are clicked", async () => {
  const user = userEvent.setup();
  const saved: Array<{ selectors: Array<{ path: string }> }> = [];
  const restore = serveCatalog(
    { entries: [], facets: [], limit: 200, truncated: false },
    {},
    (url, init) => {
      if (init?.method === "POST" && url.endsWith("/api/control/descriptors")) {
        saved.push(JSON.parse(String(init.body)));
        return Response.json({ value: { descriptorId: "created-1", revision: 1 }, snapshotVersion: "3" });
      }
      return undefined;
    },
  );
  try {
    renderCreator();
    await useFallbackExample(user, '{{"a":1,"b":2,"c":3}');
    await user.type(screen.getByLabelText("Descriptor name"), "Ordered");
    await chooseIdentityRule(user, "c", /^Accept any value/);
    await chooseIdentityRule(user, "a", /^Accept any value/);
    await chooseIdentityRule(user, "b", /^Accept any value/);
    await openReview(user);
    await user.click(screen.getByRole("button", { name: "Create descriptor" }));

    await waitFor(() => expect(saved.length).toBe(1));
    expect(saved[0]!.selectors.map(({ path }) => path)).toEqual(["a", "b", "c"]);
  } finally {
    restore();
  }
});

test("a saved exact value survives an example that no longer carries it", async () => {
  const user = userEvent.setup();
  renderCreator();
  await useFallbackExample(user, '{{"eventName":"checkout"}');
  await chooseIdentityRule(user, "eventName", /^Require "checkout"/);

  // Swap the example for one carrying a different value at the same path.
  await user.click(screen.getByRole("button", { name: /1 Example/ }));
  await user.clear(screen.getByLabelText("Fallback event JSON"));
  await user.type(screen.getByLabelText("Fallback event JSON"), '{{"eventName":"refund"}');
  await user.click(screen.getByRole("button", { name: "Continue" }));

  const trigger = await screen.findByLabelText("Identity rule for eventName");
  expect(trigger.textContent).toContain('Require "checkout"');
  expect(screen.getByText("Configured exact value differs from this example.")).toBeTruthy();
  expect(screen.getAllByText(/Matches when eventName is exactly "checkout"\./).length).toBeGreaterThan(0);
});

test("a duplicated path keeps its guided control withheld", async () => {
  const user = userEvent.setup();
  renderEditor({
    selectors: [
      { path: "eventName", expected: { type: "string", value: "checkout" } },
      { path: "eventName" },
    ],
  });

  expect(screen.queryByLabelText("Identity rule for eventName")).toBeNull();
  expect(screen.getByText(/uses the same path in more than one selector/)).toBeTruthy();
});

test("retention reads as retaining the moment it is checked", async () => {
  const user = userEvent.setup();
  renderEditor();
  await openSamplesStep(user);

  expect(screen.getByText("Not retaining")).toBeTruthy();
  expect(screen.queryByLabelText("Retention (hours)")).toBeNull();

  await user.click(screen.getByRole("checkbox", { name: "Retain future matching events" }));
  const checkbox = screen.getByRole("checkbox", { name: "Retain future matching events" });
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("Retaining")).toBeTruthy();
  expect(screen.getByText(
    "Retains the full, unredacted event payload. It may contain credentials or personal data.",
  )).toBeTruthy();

  // An invalid TTL must not survive as an invisible commit blocker.
  const hours = screen.getByLabelText("Retention (hours)");
  await user.clear(hours);
  await user.type(hours, "0");
  await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBeTrue());

  await user.click(screen.getByRole("checkbox", { name: "Retain future matching events" }));
  expect(screen.queryByLabelText("Retention (hours)")).toBeNull();
  await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBeFalse());

  await user.click(screen.getByRole("checkbox", { name: "Retain future matching events" }));
  expect((screen.getByLabelText("Retention (hours)") as HTMLInputElement).value).toBe("168");
});

const CREATE_RESULTS: Array<{
  name: string;
  samplingFails: boolean;
  expected: string;
}> = [
  { name: "a clean create", samplingFails: false, expected: "ok" },
  { name: "a failed retention patch", samplingFails: true, expected: "retention-warning" },
];

for (const { name, samplingFails, expected } of CREATE_RESULTS) {
  test(`${name} redirects once to the saved descriptor`, async () => {
    const user = userEvent.setup();
    const restore = serveCatalog(
      { entries: [], facets: [], limit: 200, truncated: false },
      {},
      (url, init) => {
        if (init?.method === "POST" && url.endsWith("/api/control/descriptors")) {
          return Response.json({ value: { descriptorId: "created-1", revision: 1 }, snapshotVersion: "3" });
        }
        if (init?.method === "PATCH" && url.endsWith("/sampling")) {
          return samplingFails
            ? Response.json({ error: { code: "conflict", message: "stale" } }, { status: 409 })
            : Response.json({ value: { descriptorId: "created-1", revision: 2 }, snapshotVersion: "4" });
        }
        return undefined;
      },
    );
    try {
      renderCreator();
      await useFallbackExample(user, '{{"eventName":"checkout"}');
      await user.type(screen.getByLabelText("Descriptor name"), "Checkout");
      await chooseIdentityRule(user, "eventName", /^Accept any value/);
      await openSamplesStep(user);
      await user.click(screen.getByRole("checkbox", { name: "Retain future matching events" }));
      await openReview(user);
      await user.click(screen.getByRole("button", { name: "Create descriptor" }));

      await waitFor(() => expect(navigation.replace).toEqual([`/descriptors/created-1?created=${expected}`]));
      expect(navigation.push).toEqual([]);
      expect(screen.queryByText("Open created descriptor")).toBeNull();
    } finally {
      restore();
    }
  });
}

test("a creation notice renders once and drops itself from the URL", async () => {
  renderWithClient(
    <DescriptorWizardView
      mode="edit"
      initialDescriptor={descriptor}
      initialNotice={{ tone: "ok", text: "Descriptor created and active." }}
      canRead
      canWrite
      canReadSamples={false}
      canWriteSampling
      canReadSuggestions={false}
      canWriteSuggestions={false}
      canWriteAi={false}
    />,
  );

  expect(screen.getAllByText("Descriptor created and active.").length).toBeGreaterThan(0);
  await waitFor(() => expect(navigation.replace).toEqual([`/descriptors/${descriptor.id}`]));
});
