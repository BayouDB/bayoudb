import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";

import type { Definition } from "@/components/console/api";
import type { DerivedPreviewColumn, DerivedPreviewResponse, DerivedView } from "@/components/console/derived-wizard";
import type { DerivedMetricDraft } from "@/lib/derived/draft";

mock.module("next/navigation", () => ({ useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }) }));

// `mock.module` must be registered before the component graph loads, so the
// value imports below are dynamic on purpose; the type imports above are
// erased and cannot pull the real module in.
const { DerivedWizard } = await import("@/components/console/derived-wizard");
const { renderWithClient } = await import("@/components/console/test-utils");

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function metric(overrides: Partial<Definition> & Pick<Definition, "id" | "name" | "metricId" | "version">): Definition {
  return {
    namespaceId: "00000000-0000-4000-8000-000000000001",
    namespaceName: "default",
    description: null,
    enabled: true,
    revision: 1,
    valueExpression: "value",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 30,
    rowSource: { kind: "event" },
    labels: [{ name: "region", path: "context.region", source: "event" }],
    timestampSource: "wall_clock",
    timestampPath: null,
    timestampEncoding: null,
    timestampFailurePolicy: null,
    descriptors: [],
    schedulingStatus: "scheduled",
    ...overrides,
  } as Definition;
}

const catalog: Definition[] = [
  metric({ id: "def-errors", name: "acceptance_errors", metricId: "ver-errors-1", version: 1 }),
  metric({ id: "def-successes", name: "acceptance_successes", metricId: "ver-successes-1", version: 1 }),
];

const namespaces = [{
  id: "00000000-0000-4000-8000-000000000001",
  name: "default",
  isDefault: true,
  revision: 1,
  metricCount: 2,
  derivedMetricCount: 1,
}];

const published: DerivedView = {
  definitionId: "derived-1",
  namespaceId: "00000000-0000-4000-8000-000000000001",
  namespaceName: "default",
  name: "acceptance_error_share",
  description: null,
  enabled: true,
  revision: 4,
  deletedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  status: "current",
  dependencyIssues: [],
  currentVersion: {
    sourceVersionId: "derived-version-1",
    version: 3,
    isCurrent: true,
    driverSlot: 0,
    outputDimensions: [{ id: "dimension-1", name: "region", driverSourceLabelName: "region" }],
    formulaAst: {
      kind: "binary",
      op: "*",
      left: { kind: "constant", value: 100 },
      right: {
        kind: "binary",
        op: "/",
        left: { kind: "input", slot: 0 },
        right: {
          kind: "binary",
          op: "+",
          left: { kind: "input", slot: 0 },
          right: { kind: "input", slot: 1 },
        },
      },
    },
    formulaSummary: "100 × (errors ÷ (errors + successes))",
    outputUnit: "percent",
    minimumGranularitySeconds: 30,
    inputs: [
      {
        slot: 0,
        alias: "errors",
        sourceDefinitionId: "def-errors",
        sourceMetricVersionId: "ver-errors-1",
        sourceDefinitionName: "Checkout errors",
        sourceMetricVersion: 1,
        aggregation: "sum",
        percentileLevel: null,
        filters: [],
        labelMappings: [{ outputDimensionId: "dimension-1", sourceLabelName: "region" }],
        missingPolicy: "zero",
      },
      {
        slot: 1,
        alias: "successes",
        sourceDefinitionId: "def-successes",
        sourceMetricVersionId: "ver-successes-1",
        sourceDefinitionName: "Checkout successes",
        sourceMetricVersion: 1,
        aggregation: "sum",
        percentileLevel: null,
        filters: [],
        labelMappings: [{ outputDimensionId: "dimension-1", sourceLabelName: "region" }],
        missingPolicy: "omit",
      },
    ],
  },
};

const columns: DerivedPreviewColumn[] = [
  { slot: 0, alias: "errors", alignmentByDimension: {} },
  { slot: 1, alias: "successes", alignmentByDimension: { region: "match" } },
];

/** The alignment answer: raw per-input values, with no `value` column at all. */
const alignmentPreview: DerivedPreviewResponse = {
  stage: "alignment",
  columns,
  rows: [
    { bucket: "2026-03-01T11:00:00Z", labels: { region: "us" }, inputs: [{ slot: 0, value: 2 }, { slot: 1, value: 8 }] },
    { bucket: "2026-03-01T11:00:30Z", labels: { region: "eu" }, inputs: [{ slot: 0, value: 4 }, { slot: 1, value: 16 }] },
  ],
  coverage: { driverRows: 2, byInput: { "0": { presentRows: 2, totalDriverRows: 2 }, "1": { presentRows: 2, totalDriverRows: 2 } } },
};

/** The calculation answer, carrying one row of each outcome. */
const calculationPreview: DerivedPreviewResponse = {
  stage: "calculation",
  columns,
  rows: [
    {
      bucket: "2026-03-01T11:00:00Z",
      labels: { region: "us" },
      inputs: [{ slot: 0, value: 2 }, { slot: 1, value: 8 }],
      value: 20,
      omissionReason: null,
    },
    {
      bucket: "2026-03-01T11:00:30Z",
      labels: { region: "eu" },
      inputs: [{ slot: 0, value: 1 }, { slot: 1, value: null }],
      value: null,
      omissionReason: "missing_input",
    },
    {
      bucket: "2026-03-01T11:01:00Z",
      labels: { region: "ap" },
      inputs: [{ slot: 0, value: 0 }, { slot: 1, value: 0 }],
      value: null,
      omissionReason: "division_by_zero",
    },
  ],
  coverage: {
    driverRows: 3,
    outputRows: 1,
    byInput: { "0": { presentRows: 3, totalDriverRows: 3 }, "1": { presentRows: 2, totalDriverRows: 3 } },
  },
};

type Call = { url: string; body: Record<string, unknown> | undefined };

/**
 * One console world: the base catalog, a clean validation, and a preview that
 * answers the stage it was actually asked for.
 *
 * Every request body is recorded, because the contract these tests defend is
 * mostly about *what the wizard sends* — a stage-less or formula-bearing
 * request is the failure mode, and it is invisible from the rendered output.
 */
function serve(options: {
  definitions?: Definition[];
  diagnostics?: { field: string; message: string }[];
  previewResponse?: (body: Record<string, unknown> | undefined) => Response;
  reviewed?: { draft: DerivedMetricDraft; changedSlots: number[] };
} = {}): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    if (url.includes("/api/control/definitions")) {
      return Response.json({ definitions: options.definitions ?? catalog });
    }
    if (url.includes("review-source-update")) {
      return Response.json(options.reviewed ?? { draft: {}, changedSlots: [] });
    }
    if (url.includes("/derived/validate")) {
      return Response.json({ diagnostics: options.diagnostics ?? [], formulaSummary: "", minimumGranularitySeconds: 30 });
    }
    if (url.includes("/derived/preview")) {
      if (options.previewResponse) return options.previewResponse(body);
      return Response.json(body?.stage === "alignment" ? alignmentPreview : calculationPreview);
    }
    return Response.json({ definitionId: "derived-1", sourceVersionId: "v", version: 4, revision: 5, versionCreated: true });
  }) as unknown as typeof fetch;
  return calls;
}

const previewCalls = (calls: Call[]) => calls.filter(({ url }) => url.includes("/derived/preview"));

async function step(user: UserEvent, label: RegExp) {
  await user.click(within(screen.getByRole("navigation", { name: "Wizard steps" })).getByRole("button", { name: label }));
}

async function runPreview(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "Run preview" }));
}

test("a new equation opens on an empty inputs workspace with one way forward", async () => {
  serve();
  renderWithClient(<DerivedWizard namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />);

  expect(screen.getByRole("heading", { name: "New equation" })).toBeTruthy();
  expect(screen.getByText("No inputs yet")).toBeTruthy();
  // Exactly one action, and no preview: there is nothing yet to preview.
  expect(screen.getAllByRole("button", { name: "Add input" })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Run preview" })).toBeNull();
  expect(await screen.findByRole("navigation", { name: "Wizard steps" })).toBeTruthy();
});

test("each step previews the question it is actually asking", async () => {
  const calls = serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />);

  await step(user, /^Align$/);
  await runPreview(user);
  await waitFor(() => expect(previewCalls(calls)).toHaveLength(1));
  expect(previewCalls(calls)[0]!.body!.stage).toBe("alignment");

  await step(user, /^Calculate$/);
  await runPreview(user);
  await waitFor(() => expect(previewCalls(calls)).toHaveLength(2));
  expect(previewCalls(calls)[1]!.body!.stage).toBe("calculation");

  await step(user, /^Review & publish$/);
  await runPreview(user);
  await waitFor(() => expect(previewCalls(calls)).toHaveLength(3));
  expect(previewCalls(calls)[2]!.body!.stage).toBe("calculation");
});

test("alignment previews a nameless draft that has no usable formula yet", async () => {
  const calls = serve();
  const user = userEvent.setup();
  renderWithClient(
    <DerivedWizard definition={{
      ...published,
      name: "",
      currentVersion: { ...published.currentVersion, formulaAst: { kind: "constant", value: 0 }, formulaSummary: "0" },
    }} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />,
  );

  await step(user, /^Align$/);
  await runPreview(user);

  const table = await screen.findByRole("table", { name: "Aligned inputs" });
  expect(previewCalls(calls)[0]!.body!.stage).toBe("alignment");
  expect(within(table).getByText("8")).toBeTruthy();
  // Alignment compiles no formula, so there is no calculated column to show.
  expect(within(table).queryByRole("columnheader", { name: "Value" })).toBeNull();
});

test("a formula that does not compile is never previewed or published behind the operator's back", async () => {
  const calls = serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />);
  await step(user, /^Calculate$/);

  await user.type(screen.getByLabelText("Formula"), " +");
  // The alias popup renders as a modal layer that hides the rest of the page,
  // so it has to be dismissed before the preview control is reachable at all.
  await user.keyboard("{Escape}");
  await runPreview(user);

  expect(await screen.findByText(/cannot run yet/)).toBeTruthy();
  // The last valid tree is still in the draft; showing numbers for it would be
  // numbers for an expression nobody can see.
  expect(previewCalls(calls)).toHaveLength(0);

  const nav = within(screen.getByRole("navigation", { name: "Wizard steps" }));
  expect((nav.getByRole("button", { name: /^Review & publish$/ }) as HTMLButtonElement).disabled).toBeTrue();
  expect(calls.some(({ url }) => url === "/api/control/derived/derived-1")).toBeFalse();
});

test("a rejected preview names the field that is wrong, not just that something is", async () => {
  serve({
    previewResponse: () => Response.json(
      {
        error: {
          code: "validation",
          message: "Request validation failed",
          fields: { labelMappings: ["slot 1 must either map or broadcast dimension region"] },
        },
      },
      { status: 400 },
    ),
  });
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />);
  await step(user, /^Align$/);
  await runPreview(user);

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("labelMappings");
  expect(alert.textContent).toContain("slot 1 must either map or broadcast dimension region");
  // The generic sentence is what made this unfixable; it must not stand alone.
  expect(alert.textContent).not.toContain("Request validation failed");
});

test("an edit keeps the last real table on screen but stops calling it current", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />);
  await step(user, /^Review & publish$/);
  await runPreview(user);

  const table = await screen.findByRole("table", { name: "Equation preview" });
  expect(within(table).getByText("20")).toBeTruthy();
  expect(screen.queryByText("Out of date")).toBeNull();

  await user.type(screen.getByLabelText("Output unit"), "s");

  expect(await screen.findByText("Out of date")).toBeTruthy();
  expect(screen.getByText("Showing previous preview")).toBeTruthy();
  // The rows survive the edit — comparing before and after is the point.
  expect(within(screen.getByRole("table", { name: "Equation preview" })).getByText("20")).toBeTruthy();
});

test("a noncanonical name blocks publishing but not preview before canonical save", async () => {
  const calls = serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />);
  await step(user, /^Review & publish$/);

  const name = screen.getByLabelText("Name");
  await user.clear(name);
  await user.type(name, "Checkout error share");

  expect((screen.getByRole("button", { name: "Save equation" }) as HTMLButtonElement).disabled).toBeTrue();
  expect(screen.getAllByText("Use 1–63 lowercase letters, digits, and single underscores; start with a letter and end with a letter or digit.").length).toBeGreaterThan(0);
  expect(screen.getByText("Publishing is blocked:")).toBeTruthy();

  await runPreview(user);
  expect(await screen.findByRole("table", { name: "Equation preview" })).toBeTruthy();
  expect(previewCalls(calls)[0]!.body!.stage).toBe("calculation");

  await user.clear(name);
  await user.type(name, "checkout_error_share");
  const save = screen.getByRole("button", { name: "Save equation" }) as HTMLButtonElement;
  await waitFor(() => expect(save.disabled).toBeFalse());
  await user.click(save);
  await waitFor(() => expect(calls.some(({ url, body }) => url.endsWith("/api/control/derived/derived-1") && body?.name === "checkout_error_share")).toBeTrue());
});

test("review states coverage, the pinned versions, and the cost of a version-bearing edit", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />);
  await step(user, /^Review & publish$/);

  expect(screen.queryByText(/Publishing mints a new version/)).toBeNull();
  const pinned = within(screen.getByRole("table", { name: "Source versions" }));
  expect(pinned.getByText("errors (Base metric)")).toBeTruthy();
  expect(pinned.getByText("acceptance_errors v1")).toBeTruthy();
  expect(pinned.getByText("decides buckets and label combinations")).toBeTruthy();
  expect(pinned.getByText("row omitted")).toBeTruthy();
  expect(screen.getByText("100 × (errors ÷ (errors + successes))")).toBeTruthy();

  const evidence = within(screen.getByRole("region", { name: "Preview evidence" }));
  expect(evidence.getByText(/No preview has been run/)).toBeTruthy();
  await runPreview(user);
  await waitFor(() => expect(evidence.getByText(/1 of 3 base-metric rows produced a value/)).toBeTruthy());
  expect(evidence.getByText(/errors 3\/3 · successes 2\/3/)).toBeTruthy();

  await user.clear(screen.getByLabelText("Output unit"));
  await user.type(screen.getByLabelText("Output unit"), "ratio");
  expect(await screen.findByText(/Publishing mints a new version/)).toBeTruthy();
});

test("reviewing a source update re-opens on inputs and retires the stale preview", async () => {
  const reviewed = {
    draft: {
      ...published.currentVersion,
      name: published.name,
      description: null,
      enabled: true,
      inputs: published.currentVersion.inputs.map((input, index) => ({
        ...input,
        aggregationConfirmed: index !== 0,
        labelMappings: [],
        confirmedBroadcastDimensionIds: [],
        sourceMetricVersionId: index === 0 ? "ver-errors-2" : input.sourceMetricVersionId,
      })),
      outputDimensions: [{ id: "dimension-1", name: "region", driverSourceLabelName: null, driverMappingConfirmed: false }],
    } as unknown as DerivedMetricDraft,
    changedSlots: [0],
  };
  serve({ reviewed });

  const user = userEvent.setup();
  renderWithClient(
    <DerivedWizard definition={{
      ...published,
      status: "needs_review",
      dependencyIssues: [{ slot: 0, alias: "errors", sourceDefinitionId: "def-errors", sourceMetricVersionId: "ver-errors-1", issue: "superseded" }],
    }} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />,
  );
  await step(user, /^Review & publish$/);
  await runPreview(user);
  await screen.findByRole("table", { name: "Equation preview" });

  await user.click(screen.getByRole("button", { name: "Review source update" }));

  const announcement = await screen.findByRole("status");
  expect(announcement.textContent).toContain("Re-pinned 1 input");
  expect(announcement.textContent).toContain("Review the affected inputs and reconnect alignment");
  // Back on the first step with the re-pinned input flagged, and the preview
  // that described the old pin gone rather than left standing.
  expect(screen.getByRole("radiogroup", { name: "Input that shapes result rows" })).toBeTruthy();
  expect(screen.getByText("Needs review")).toBeTruthy();
  expect(screen.queryByRole("table", { name: "Equation preview" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Run preview" })).toBeNull();
});

test("the wizard chrome is navigable and the step body is the only scrolling region", () => {
  serve();
  renderWithClient(<DerivedWizard definition={published} namespaces={namespaces} initialNamespaceId="00000000-0000-4000-8000-000000000001" returnTo={null} />);

  const nav = within(screen.getByRole("navigation", { name: "Wizard steps" }));
  expect(nav.getByRole("button", { name: /^Inputs$/ })).toBeTruthy();
  expect(nav.getByRole("button", { name: /^Review & publish$/ })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Edit acceptance_error_share" })).toBeTruthy();
  // Scroll containment has no accessible counterpart to assert on; the labelled
  // surface is the one place it may live, so it is checked where it is set.
  expect(screen.getByLabelText("Equation authoring wizard").className).toContain("overflow-auto");
});
