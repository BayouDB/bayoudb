import { describe, expect, test } from "bun:test";

import { catalogConflictFrom } from "./catalog-constraints";
import type { Database } from "./client";
import { listNamespacesUsing } from "./namespaces";
import { derivedMetricDefinitions, metricDefinitions, namespaces } from "./schema";

const DEFAULT_ID = "018f47a8-20cf-7af7-8f14-4fe57df09800";
const ALPHA_ID = "018f47a8-20cf-7af7-8f14-4fe57df09801";
const ALPHA_SECOND_ID = "018f47a8-20cf-7af7-8f14-4fe57df09802";

/**
 * The list query is intentionally three independent reads: namespace rows and
 * one live-only grouped count per catalog. This small Drizzle-shaped fake keeps
 * that boundary observable without pretending to emulate SQL ordering.
 */
function listDatabase(
  namespaceRows: unknown[],
  metricCounts: unknown[],
  derivedCounts: unknown[],
): Database {
  const builder = (rows: unknown[]) => {
    const self: Record<string, unknown> = {};
    self.from = (table: unknown) => builder(
      table === namespaces ? namespaceRows : table === metricDefinitions ? metricCounts : derivedCounts,
    );
    for (const method of ["where", "groupBy", "orderBy"]) self[method] = () => self;
    self.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
    return self;
  };
  return { select: () => builder([]) } as unknown as Database;
}

describe("namespace repository", () => {
  test("returns live rows default-first with live base and derived counts", async () => {
    const rows = await listNamespacesUsing(listDatabase(
      [
        { id: DEFAULT_ID, name: "default", isDefault: true, revision: 1 },
        { id: ALPHA_ID, name: "alpha", isDefault: false, revision: 3 },
        { id: ALPHA_SECOND_ID, name: "Alpha", isDefault: false, revision: 2 },
      ],
      [{ namespaceId: DEFAULT_ID, total: 2 }, { namespaceId: ALPHA_ID, total: 1 }],
      [{ namespaceId: DEFAULT_ID, total: 4 }, { namespaceId: ALPHA_SECOND_ID, total: 3 }],
    ));
    // The repository's SQL defines this ordering. The fixture already reflects
    // it so this assertion defends the public view and live-only count merge.
    expect(rows).toEqual([
      { id: DEFAULT_ID, name: "default", isDefault: true, revision: 1, metricCount: 2, derivedMetricCount: 4 },
      { id: ALPHA_ID, name: "alpha", isDefault: false, revision: 3, metricCount: 1, derivedMetricCount: 0 },
      { id: ALPHA_SECOND_ID, name: "Alpha", isDefault: false, revision: 2, metricCount: 0, derivedMetricCount: 3 },
    ]);
  });

  test("maps the authoritative namespace unique index to the operator conflict", () => {
    const error = catalogConflictFrom({ code: "23505", constraint_name: "namespaces_live_name_key" });
    expect(error).toMatchObject({ code: "conflict", message: "A namespace with this name already exists" });
  });
});
