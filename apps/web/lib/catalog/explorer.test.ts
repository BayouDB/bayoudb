import { expect, test } from "bun:test";
import type { UserPrincipal } from "../db/access-control";
import type { Database } from "../db/client";
import type { ControlPermission } from "../auth/authorization";
import { exploreCatalogUsing } from "./explorer";
import { parseExplorerRequest, type CatalogExplorerAccess } from "../clickhouse/catalog-explorer";
const id = "00000000-0000-4000-8000-000000000001";
const principal = (permissions: ControlPermission[]): UserPrincipal => ({ tenantId: "default", kind: "user", subject: "operator", name: "Operator", email: "test@example.com", passwordChangeRequired: false, roles: [{ id: "role", name: "Role", systemKey: null, permissions, namespaceAccess: { kind: "all" } }] });
test("catalog search authorizes each scope before reading and hides descriptor names without metadata permission", async () => {
  let reads = 0;
  const db = { select: () => { reads++; return { from: () => ({ where: () => Promise.resolve([{ id, name: "Private descriptor" }]) }) }; } } as unknown as Database;
  const calls: CatalogExplorerAccess[] = [];
  const query = async (access: CatalogExplorerAccess) => { calls.push(access); return { entries: [], nextCursor: null }; };
  await expect(exploreCatalogUsing(db, principal(["descriptors:read"]), null, query)).rejects.toThrow("Permission required");
  expect(reads).toBe(0);
  await exploreCatalogUsing(db, principal(["descriptor_samples:read"]), { scope: "all", search: "" }, query);
  expect(calls.at(-1)).toEqual({ descriptors: [{ id, name: "Matched event" }], unmatchedId: null });
  await exploreCatalogUsing(db, principal(["unmatched_samples:read"]), { scope: "all", search: "" }, query);
  expect(calls.at(-1)).toEqual({ descriptors: [], unmatchedId: id });
  await expect(exploreCatalogUsing(db, principal(["unmatched_samples:read"]), { scope: "descriptor", descriptorId: id, search: "" }, query)).rejects.toThrow("Descriptor");
  await exploreCatalogUsing(db, principal(["descriptor_samples:read", "descriptors:read", "unmatched_samples:read"]), { scope: "descriptor", descriptorId: id, search: "" }, query);
  expect(calls.at(-1)).toEqual({ descriptors: [{ id, name: "Private descriptor" }], unmatchedId: null });
});
test("catalog requests reject oversized search, invalid scopes and caller-provided access lists", () => {
  for (const input of [{ scope: "all", search: "x".repeat(161) }, { scope: "unmatched", descriptorId: id, search: "" }, { scope: "all", search: "", descriptorIds: [id] }]) expect(() => parseExplorerRequest(input)).toThrow();
});
