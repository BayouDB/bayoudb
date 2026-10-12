import { afterEach, expect, test } from "bun:test";
import { cleanup, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { IngestOverview, OverviewMetric } from "@/lib/clickhouse/overview-types";
import { NamespaceOverviewPanel } from "./ingest-overview";
import type { Namespace } from "./api";
import { renderWithClient } from "./test-utils";

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });
const namespaces: Namespace[] = [
  { id: "alpha", name: "Alpha", isDefault: true, revision: 1, metricCount: 2, derivedMetricCount: 1 },
  { id: "beta", name: "Beta", isDefault: false, revision: 1, metricCount: 1, derivedMetricCount: 0 },
  { id: "empty", name: "Empty", isDefault: false, revision: 1, metricCount: 0, derivedMetricCount: 2 },
];
const metric = (namespaceId: string, name: string, observations: number): OverviewMetric => ({
  namespaceId, namespaceName: namespaceId, name, definitionId: name, metricId: name,
  observations, series: 2, lastSeen: "2026-10-12T12:00:00Z", received: 0, accepted: 0,
  rejected: 0, unmatched: 0, evaluated: 10, filterSkipped: 0, filterFailed: 1,
  extractionFailed: 2, valueMissed: 0, emitted: observations,
});
const data: IngestOverview = {
  window: "hour", from: "2026-10-12T11:00:00Z", to: "2026-10-12T12:00:00Z", traffic: null,
  metrics: [metric("alpha", "requests", 100), metric("alpha", "latency", 200), metric("beta", "requests", 900)],
};
function respond(body: IngestOverview = data) {
  globalThis.fetch = (async () => Response.json(body)) as unknown as typeof fetch;
}

test("overview groups by namespace, includes equation-only scopes, and hides metric rows", async () => {
  respond();
  renderWithClient(<NamespaceOverviewPanel namespaces={namespaces} />);
  await screen.findByText("300");
  const table = screen.getByRole("table", { name: "Namespace ingest summaries" });
  const alpha = within(table).getByRole("row", { name: /Alpha/ });
  expect(within(alpha).getByText("300")).toBeTruthy();
  expect(within(alpha).getByText("6")).toBeTruthy();
  expect(within(alpha).getByRole("link").getAttribute("href")).toBe("/?namespace=alpha");
  expect(within(table).getByRole("row", { name: /Empty/ }).textContent).toContain("0");
  expect(screen.queryByRole("link", { name: "requests" })).toBeNull();
  expect(screen.queryByLabelText("Organization traffic")).toBeNull();
});

test("namespace drill-down shows only its metrics and preserves scope in catalog links", async () => {
  respond();
  renderWithClient(<NamespaceOverviewPanel namespaces={namespaces} namespaceId="alpha" />);
  const table = await screen.findByRole("table", { name: /Metric ingest statistics/ });
  expect(within(table).getAllByRole("row")).toHaveLength(3);
  expect(within(table).queryByText("900")).toBeNull();
  expect(within(table).getByRole("link", { name: "requests" }).getAttribute("href")).toBe("/metrics?namespace=alpha&kind=metrics&selected=requests");
  expect(screen.getByRole("link", { name: "All namespaces" }).getAttribute("href")).toBe("/");
  const summary = screen.getByRole("region", { name: "Namespace activity" });
  expect(within(summary).getByText("300")).toBeTruthy();
  expect(within(summary).getByText("4")).toBeTruthy();
  expect(within(summary).getByText("20")).toBeTruthy();
  expect(within(summary).getByText("6")).toBeTruthy();
  expect(within(summary).getByText(/2 base metrics · 1 equation · 2 with data/)).toBeTruthy();
  expect(within(summary).getByText("0.08 / sec · 1h average")).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("button", { name: "Daily" }));
  await screen.findByRole("table", { name: /last 24 hours/ });
  expect(within(summary).getByText("<0.01 / sec · 24h average")).toBeTruthy();
});

test("unavailable storage retains namespace configuration without false zero statistics", async () => {
  globalThis.fetch = (async () => Response.json({ error: { message: "unavailable" } }, { status: 503 })) as unknown as typeof fetch;
  renderWithClient(<NamespaceOverviewPanel namespaces={namespaces} />);
  await screen.findByText("Ingest statistics unavailable.");
  const row = screen.getByRole("row", { name: /Alpha/ });
  expect(within(row).getByText("2")).toBeTruthy();
  expect(within(row).getAllByText("—")).toHaveLength(4);
});

test("an unknown namespace stays explicit and an empty namespace explains equations", async () => {
  respond();
  const view = renderWithClient(<NamespaceOverviewPanel namespaces={namespaces} namespaceId="gone" />);
  expect(screen.getByText(/This namespace is unavailable/)).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
  view.rerender(<NamespaceOverviewPanel namespaces={namespaces} namespaceId="empty" />);
  await screen.findByText(/No base metrics in this namespace/);
  expect(screen.getByRole("link", { name: /Open catalog/ }).getAttribute("href")).toBe("/metrics?namespace=empty");
  const summary = screen.getByRole("region", { name: "Namespace activity" });
  expect(within(summary).getAllByText("0")).toHaveLength(6);
  expect(within(summary).getByText("None in this window")).toBeTruthy();
});

test("namespace summary keeps configuration but shows unavailable aggregates on failure", async () => {
  globalThis.fetch = (async () => Response.json({ error: { message: "unavailable" } }, { status: 503 })) as unknown as typeof fetch;
  renderWithClient(<NamespaceOverviewPanel namespaces={namespaces} namespaceId="alpha" />);
  await screen.findByText("Ingest statistics unavailable.");
  const summary = screen.getByRole("region", { name: "Namespace activity" });
  expect(within(summary).getByText(/2 base metrics · 1 equation · — with data/)).toBeTruthy();
  expect(within(summary).getAllByText("—")).toHaveLength(7);
  expect(within(summary).queryByText("0")).toBeNull();
});

test("namespace summary uses the latest ingestion and sums filtered and missing values", async () => {
  respond({ ...data, metrics: [
    { ...metric("alpha", "first", 100), lastSeen: "2026-10-12T10:00:00Z", filterSkipped: 2, valueMissed: 3 },
    { ...metric("alpha", "second", 0), lastSeen: null, filterSkipped: 4, valueMissed: 5 },
    { ...metric("alpha", "third", 200), lastSeen: "2026-10-12T11:00:00Z" },
    { ...metric("beta", "unrelated", 900), lastSeen: "2026-10-12T12:00:00Z", filterSkipped: 100, valueMissed: 100 },
  ] });
  renderWithClient(<NamespaceOverviewPanel namespaces={namespaces} namespaceId="alpha" />);
  const summary = screen.getByRole("region", { name: "Namespace activity" });
  await within(summary).findByText("300");
  expect(within(summary).getByText(/Filtered out/).textContent).toBe("Filtered out 6");
  expect(within(summary).getByText(/Missing values/).textContent).toBe("Missing values 8");
  expect(within(summary).getByText(new Date("2026-10-12T11:00:00Z").toLocaleString())).toBeTruthy();
});
