import { describe, expect, test } from "bun:test";

import {
  authorizedNamespaceIds,
  hasPermission,
  requireNamespacePermission,
  requirePermission,
} from "./authorization";
import type { UserPrincipal } from "./session";

function principal(roles: UserPrincipal["roles"]): UserPrincipal {
  return { tenantId: "default",
    kind: "user",
    subject: "user-1",
    name: "Test user",
    email: "user@example.com",
    roles,
    passwordChangeRequired: false,
  };
}

describe("authorization policy", () => {
  test("Administrator bypasses global and namespace checks", () => {
    const administrator = principal([{
      id: "administrator-role",
      name: "Administrator",
      systemKey: "administrator",
      permissions: [],
      namespaceAccess: { kind: "all" },
    }]);

    expect(hasPermission(administrator, "descriptor_samples:read")).toBe(true);
    expect(hasPermission(administrator, "definitions:write", "namespace-b")).toBe(true);
    expect(authorizedNamespaceIds(administrator, "queries:read")).toBe("all");
  });

  test("global permissions ignore namespace scope", () => {
    const user = principal([{
      id: "operator",
      name: "Operator",
      systemKey: null,
      permissions: ["descriptors:read", "descriptor_samples:read"],
      namespaceAccess: { kind: "selected", namespaceIds: ["namespace-a"] },
    }]);

    expect(hasPermission(user, "descriptors:read")).toBe(true);
    expect(hasPermission(user, "descriptors:read", "namespace-b")).toBe(true);
    expect(() => requirePermission(user, "descriptor_samples:read")).not.toThrow();
  });

  test("selected and all namespace grants are evaluated on the same role", () => {
    const user = principal([
      {
        id: "selected",
        name: "Selected",
        systemKey: null,
        permissions: ["definitions:read", "definitions:write"],
        namespaceAccess: { kind: "selected", namespaceIds: ["namespace-a"] },
      },
      {
        id: "all-query",
        name: "All query",
        systemKey: null,
        permissions: ["queries:read"],
        namespaceAccess: { kind: "all" },
      },
    ]);

    expect(hasPermission(user, "definitions:write", "namespace-a")).toBe(true);
    expect(hasPermission(user, "definitions:write", "namespace-b")).toBe(false);
    expect(hasPermission(user, "queries:read", "namespace-b")).toBe(true);
    expect(authorizedNamespaceIds(user, "definitions:read")).toEqual(new Set(["namespace-a"]));
    expect(authorizedNamespaceIds(user, "queries:read")).toBe("all");
    expect(() => requireNamespacePermission(user, "definitions:write", "namespace-b", "Metric definition"))
      .toThrow("Metric definition not found");
  });

  test("namespace permission without an explicit namespace means any grant", () => {
    const selected = principal([{
      id: "selected",
      name: "Selected",
      systemKey: null,
      permissions: ["queries:read"],
      namespaceAccess: { kind: "selected", namespaceIds: ["namespace-a"] },
    }]);
    const empty = principal([{
      id: "empty",
      name: "Empty",
      systemKey: null,
      permissions: ["queries:read"],
      namespaceAccess: { kind: "selected", namespaceIds: [] },
    }]);

    expect(hasPermission(selected, "queries:read")).toBe(true);
    expect(hasPermission(empty, "queries:read")).toBe(false);
  });
});
