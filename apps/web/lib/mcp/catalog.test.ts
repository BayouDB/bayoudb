import { describe, expect, test } from "bun:test";

import type { Database } from "../db/client";
import { listMcpDescriptorsUsing, listMcpNamespacesUsing } from "./catalog";

function databaseReturning(rows: unknown[]): Database {
  const query: Record<string, unknown> = {};
  for (const method of ["from", "where", "orderBy", "limit"]) {
    query[method] = () => query;
  }
  query.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
  return { select: () => query } as unknown as Database;
}

describe("bounded MCP catalog reads", () => {
  test("returns an opaque continuation only when another namespace exists", async () => {
    const page = await listMcpNamespacesUsing(databaseReturning([
      { id: "a", name: "Alpha", isDefault: true, revision: 1 },
      { id: "b", name: "Beta", isDefault: false, revision: 2 },
      { id: "c", name: "Gamma", isDefault: false, revision: 1 },
    ]), { limit: 2 });

    expect(page.items.map(({ name }) => name)).toEqual(["Alpha", "Beta"]);
    expect(page.nextCursor).toBeString();
    expect(page.nextCursor).not.toContain("Beta");
    await expect(listMcpNamespacesUsing(
      databaseReturning([]),
      { cursor: page.nextCursor! },
    )).resolves.toEqual({ items: [], nextCursor: null });
  });

  test("rejects forged cursors and out-of-range limits before storage", async () => {
    const database = {} as Database;
    await expect(listMcpNamespacesUsing(database, { cursor: "not-a-cursor" }))
      .rejects.toMatchObject({ code: "validation" });
    await expect(listMcpNamespacesUsing(database, { limit: 101 }))
      .rejects.toMatchObject({ code: "validation" });
  });

  test("maps descriptor rows to summaries without returning selector payloads", async () => {
    const page = await listMcpDescriptorsUsing(databaseReturning([{
      id: "descriptor-a",
      name: "Checkout",
      enabled: true,
      revision: 4,
      selectorCount: 3,
      samplingEnabled: true,
      samplingTtlHours: 48,
    }]), { limit: 10 });

    expect(page).toEqual({
      items: [{
        id: "descriptor-a",
        name: "Checkout",
        enabled: true,
        revision: 4,
        selectorCount: 3,
        sampling: { enabled: true, ttlHours: 48 },
      }],
      nextCursor: null,
    });
  });
});
