import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent, type UserEvent } from "@testing-library/user-event";

import type { Definition } from "@/components/console/api";
import type { DerivedPreviewResponse, DerivedView } from "@/components/console/derived-wizard";

mock.module("next/navigation", () => ({ useRouter: () => ({ push: () => {}, refresh: () => {} }) }));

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
    description: null,
    enabled: true,
    revision: 1,
    valueExpression: "value",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 30,
    labels: [{ name: "region", path: "context.region" }],
    timestampSource: "wall_clock",
    timestampPath: null,
    timestampEncoding: null,
    timestampFailurePolicy: null,
    descriptors: [],
    schedulingStatus: "scheduled",
    ...overrides,
  };
}

const catalog: Definition[] = [
  metric({ id: "def-errors", name: "Checkout errors", metricId: "ver-errors-1", version: 1 }),
  metric({ id: "def-successes", name: "Checkout successes", metricId: "ver-successes-1", version: 1 }),
];

const published: DerivedView = {
  definitionId: "derived-1",
  name: "Checkout error share",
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
    formulaSummary: "100 × errors ÷ (errors + successes)",
    outputUnit: "percent",
    minimumGranularitySeconds: 30,
    inputs: [
      {
        slot: 0,
        alias: "errors",
        sourceDefinitionId: "def-errors",
        sourceMetricVersionId: "ver-errors-1",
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
        aggregation: "sum",
        percentileLevel: null,
        filters: [],
        labelMappings: [{ outputDimensionId: "dimension-1", sourceLabelName: "region" }],
        missingPolicy: "omit",
      },
    ],
  },
};

const preview: DerivedPreviewResponse = {
  columns: [
    { slot: 0, alias: "errors", alignmentByDimension: {} },
    { slot: 1, alias: "successes", alignmentByDimension: { region: "match" } },
  ],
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
  coverage: { driverRows: 3, outputRows: 1, byInput: { "0": { presentRows: 3, totalDriverRows: 3 }, "1": { presentRows: 2, totalDriverRows: 3 } } },
};

/** One console world: the base catalog, a clean validation, and one preview. */
function serve(options: { preview?: DerivedPreviewResponse; diagnostics?: { field: string; message: string }[] } = {}) {
  const calls: { url: string; body: unknown }[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/api/control/definitions")) return Response.json({ definitions: catalog });
    if (url.includes("/derived/validate")) {
      return Response.json({ diagnostics: options.diagnostics ?? [], formulaSummary: "", minimumGranularitySeconds: 30 });
    }
    if (url.includes("/derived/preview")) return Response.json(options.preview ?? preview);
    return Response.json({ definitionId: "derived-1", sourceVersionId: "v", version: 4, revision: 5, versionCreated: true });
  }) as unknown as typeof fetch;
  return calls;
}

async function step(user: UserEvent, label: RegExp) {
  await user.click(within(screen.getByRole("navigation", { name: "Wizard steps" })).getByRole("button", { name: label }));
}

test("the inputs step pins two sources, names them, and gives one the row set", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard onClose={() => {}} />);

  await user.click(await screen.findByLabelText("Metric"));
  await user.click(await screen.findByRole("option", { name: "Checkout errors" }));
  await user.click(screen.getByRole("button", { name: "Add input" }));

  await user.click(screen.getByLabelText("Metric"));
  await user.click(await screen.findByRole("option", { name: "Checkout successes" }));
  await user.click(screen.getByRole("button", { name: "Add input" }));

  expect((screen.getByLabelText("Input 1 name") as HTMLInputElement).value).toBe("checkout_errors");
  expect((screen.getByLabelText("Input 2 name") as HTMLInputElement).value).toBe("checkout_successes");
  // The first pin drives; the second is offered as an alternative driver.
  expect(screen.getByText("Driver")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Use checkout_successes as driver" })).toBeTruthy();
  // Nothing asked the operator for an identifier: the pinned version UUID is
  // carried by the draft and never rendered.
  expect(screen.queryByText(/ver-errors-1/)).toBeNull();
  expect(screen.queryByText(/ver-successes-1/)).toBeNull();
});

test("a string source offers only its one admissible aggregate", async () => {
  serve();
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    if (String(input).includes("/api/control/definitions")) {
      return Response.json({
        definitions: [metric({ id: "def-plan", name: "Plan", metricId: "ver-plan-1", version: 1, valueType: "string" })],
      });
    }
    return Response.json({});
  }) as unknown as typeof fetch;
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard onClose={() => {}} />);

  await user.click(await screen.findByLabelText("Metric"));
  await user.click(await screen.findByRole("option", { name: "Plan" }));
  await user.click(screen.getByRole("button", { name: "Add input" }));

  await user.click(screen.getByLabelText("plan aggregate"));
  const options = await screen.findAllByRole("option");
  expect(options.map((option) => option.textContent)).toEqual(["Distinct values"]);
});

test("the align step confirms broadcast in the operator's words, never as a default", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} onClose={() => {}} />);
  await step(user, /align/i);

  // Exact copy: the choice has to read as a decision, not as a fallback.
  const broadcast = screen.getByRole("button", { name: "Use one value for every region" });
  expect(broadcast).toBeTruthy();
  expect(screen.getByText("matched on region")).toBeTruthy();

  await user.click(broadcast);
  expect(screen.getByText("broadcast")).toBeTruthy();
  // Every source label the dimensions do not consume is named as rolled up.
  expect(screen.getByText(/successes: region — rolled up/)).toBeTruthy();
});

test("an unconfirmed driver dimension blocks the align step by name", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} onClose={() => {}} />);
  await step(user, /align/i);

  await user.click(screen.getByRole("checkbox", { name: /^Confirm dimension region/ }));
  expect(await screen.findByText("dimension region needs a confirmed driver label")).toBeTruthy();
});

test("the calculate step builds an expression from chips and reads it back in aliases", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} onClose={() => {}} />);
  await step(user, /calculate/i);

  expect(screen.getByText("100 × errors ÷ (errors + successes)")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Clear formula" }));
  await user.click(screen.getByRole("button", { name: "Insert errors" }));
  await user.click(screen.getByRole("button", { name: "Divide" }));
  await user.click(screen.getByRole("button", { name: "Insert successes" }));
  expect(screen.getByText("errors ÷ successes")).toBeTruthy();

  // A half-built expression explains itself instead of silently doing nothing.
  await user.click(screen.getByRole("button", { name: "Subtract" }));
  expect(screen.getAllByText("the formula ends where a value was expected").length).toBeGreaterThan(0);
});

test("a template is applied from named operands, not typed", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} onClose={() => {}} />);
  await step(user, /calculate/i);

  await user.click(screen.getByLabelText("Template"));
  await user.click(await screen.findByRole("option", { name: /Difference/ }));
  await user.click(screen.getByLabelText("Starting value"));
  await user.click(await screen.findByRole("option", { name: "errors" }));
  await user.click(screen.getByLabelText("Subtracted value"));
  await user.click(await screen.findByRole("option", { name: "successes" }));
  await user.click(screen.getByRole("button", { name: "Apply Difference" }));

  expect(screen.getByText("errors - successes")).toBeTruthy();
});

test("a preview shows each omission as its own explained outcome", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} onClose={() => {}} />);
  await step(user, /calculate/i);
  await user.click(screen.getByRole("button", { name: "Run preview" }));

  const table = await screen.findByRole("table", { name: "Derived preview" });
  await waitFor(() => expect(within(table).getByText("omitted (missing input)")).toBeTruthy());
  expect(within(table).getByText("omitted (division by zero)")).toBeTruthy();
  // A missing input is a value the row is missing, not a failed query.
  expect(screen.queryByText(/query failed/i)).toBeNull();
});

test("the review step states coverage and warns that a version-bearing edit mints a version", async () => {
  serve();
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} onClose={() => {}} />);
  await step(user, /review/i);

  expect(screen.queryByText(/Publishing mints a new version/)).toBeNull();
  const summary = within(screen.getByRole("table", { name: "Pinned source versions" }));
  expect(summary.getByText("errors (driver)")).toBeTruthy();
  expect(summary.getByText("Checkout errors v1")).toBeTruthy();
  expect(summary.getByText("treated as zero")).toBeTruthy();
  expect(screen.getByText("100 × errors ÷ (errors + successes)")).toBeTruthy();
  expect(screen.getByText("30 seconds")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Run preview" }));
  await waitFor(() => expect(screen.getByText(/1 of 3 driver rows produced a value/)).toBeTruthy());
  expect(screen.getByText(/errors 3\/3 · successes 2\/3/)).toBeTruthy();

  await user.clear(screen.getByLabelText("Output unit"));
  await user.type(screen.getByLabelText("Output unit"), "ratio");
  expect(await screen.findByText(/Publishing mints a new version/)).toBeTruthy();
});

test("publishing refuses to write while the server reports a diagnostic", async () => {
  const calls = serve({ diagnostics: [{ field: "inputs", message: "slot 1 has an unconfirmed aggregate" }] });
  const user = userEvent.setup();
  renderWithClient(<DerivedWizard definition={published} onClose={() => {}} />);
  await step(user, /review/i);
  await user.click(screen.getByRole("button", { name: "Save derived metric" }));

  expect(await screen.findByText("inputs: slot 1 has an unconfirmed aggregate")).toBeTruthy();
  // The authoritative check runs first; nothing reached the mutation route.
  expect(calls.some(({ url }) => url === "/api/control/derived/derived-1")).toBeFalse();
});

test("a needs_review definition offers the source review that re-opens the same steps", async () => {
  const reviewed = {
    draft: {
      ...published.currentVersion,
      name: published.name,
      description: null,
      enabled: true,
      inputs: published.currentVersion.inputs.map((input, index) => ({
        ...input,
        aggregationConfirmed: index !== 0,
        labelMappings: index === 0 ? [] : input.labelMappings,
        confirmedBroadcastDimensionIds: [],
        sourceMetricVersionId: index === 0 ? "ver-errors-2" : input.sourceMetricVersionId,
      })),
      outputDimensions: [{ id: "dimension-1", name: "region", driverSourceLabelName: null, driverMappingConfirmed: false }],
    },
    changedSlots: [0],
  };
  globalThis.fetch = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/control/definitions")) return Response.json({ definitions: catalog });
    if (url.includes("review-source-update")) return Response.json(reviewed);
    return Response.json({});
  }) as unknown as typeof fetch;

  const user = userEvent.setup();
  renderWithClient(
    <DerivedWizard
      definition={{
        ...published,
        status: "needs_review",
        dependencyIssues: [{ slot: 0, alias: "errors", sourceDefinitionId: "def-errors", sourceMetricVersionId: "ver-errors-1", issue: "superseded" }],
      }}
      onClose={() => {}}
    />,
  );
  await step(user, /review/i);
  await user.click(screen.getByRole("button", { name: "Review source update" }));

  // The invalidated draft comes back through the first step, unconfirmed.
  expect((await screen.findByRole("status")).textContent).toContain("Re-pinned 1 input");
  expect(screen.getByRole("checkbox", { name: /^Confirm the errors aggregate/ }).getAttribute("aria-checked")).toBe("false");
});

test("the wizard chrome is navigable and the step body is the only scrolling region", () => {
  serve();
  renderWithClient(<DerivedWizard definition={published} onClose={() => {}} />);

  expect(screen.getByRole("navigation", { name: "Wizard steps" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Edit Checkout error share" })).toBeTruthy();
  // One labelled scrolling surface holds the wizard; the prose above it does not scroll.
  expect(screen.getByLabelText("Derived metric authoring wizard").className).toContain("overflow-auto");
});
