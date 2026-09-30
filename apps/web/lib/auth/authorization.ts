import { ApplicationError, notFound } from "../errors/application-error";
import type { UserPrincipal } from "./session";

/** Keep this order stable: role editors and persistence use it as the canonical order. */
export const ALL_CONTROL_PERMISSIONS = [
  "descriptors:read",
  "descriptors:write",
  "definitions:read",
  "definitions:write",
  "namespaces:manage",
  "ingestion_keys:read",
  "ingestion_keys:write",
  "validation:write",
  "descriptor_samples:read",
  "unmatched_samples:read",
  "queries:read",
] as const;

export type ControlPermission = (typeof ALL_CONTROL_PERMISSIONS)[number];
export type NamespacePermission = Extract<
  ControlPermission,
  "definitions:read" | "definitions:write" | "queries:read"
>;

function isAdministrator(principal: UserPrincipal): boolean {
  return principal.roles.some((role) => role.systemKey === "administrator");
}

function isNamespacePermission(permission: ControlPermission): permission is NamespacePermission {
  return permission === "definitions:read" || permission === "definitions:write" || permission === "queries:read";
}

function grantHasNamespace(grant: UserPrincipal["roles"][number], namespaceId: string): boolean {
  return grant.namespaceAccess.kind === "all" || grant.namespaceAccess.namespaceIds.includes(namespaceId);
}

/**
 * A permission and its namespace scope must come from one role grant. We never
 * cross-product permissions from one role with namespace IDs from another.
 */
export function hasPermission(
  principal: UserPrincipal,
  permission: ControlPermission,
  namespaceId?: string,
): boolean {
  if (isAdministrator(principal)) return true;
  const namespaceScoped = isNamespacePermission(permission);
  return principal.roles.some((grant) => {
    if (!grant.permissions.includes(permission)) return false;
    if (!namespaceScoped) return true;
    if (namespaceId === undefined) {
      return grant.namespaceAccess.kind === "all" || grant.namespaceAccess.namespaceIds.length > 0;
    }
    return grantHasNamespace(grant, namespaceId);
  });
}

export function requirePermission(principal: UserPrincipal, permission: ControlPermission): void {
  if (!hasPermission(principal, permission)) {
    throw new ApplicationError("forbidden", "Permission required");
  }
}

export function requireNamespacePermission(
  principal: UserPrincipal,
  permission: NamespacePermission,
  namespaceId: string,
  resource: string,
): void {
  if (!hasPermission(principal, permission, namespaceId)) throw notFound(resource);
}

export function requireAdministrator(principal: UserPrincipal): void {
  if (!isAdministrator(principal)) throw new ApplicationError("forbidden", "Administrator permission required");
}

export function authorizedNamespaceIds(
  principal: UserPrincipal,
  permission: NamespacePermission,
): "all" | ReadonlySet<string> {
  if (isAdministrator(principal)) return "all";
  const namespaceIds = new Set<string>();
  for (const grant of principal.roles) {
    if (!grant.permissions.includes(permission)) continue;
    if (grant.namespaceAccess.kind === "all") return "all";
    for (const namespaceId of grant.namespaceAccess.namespaceIds) namespaceIds.add(namespaceId);
  }
  return namespaceIds;
}

/** Tenant administrators never acquire authority over global identities/storage. */
export function requireDeploymentAdministrator(principal: UserPrincipal): void {
  if (principal.subject !== "deployment-admin") {
    throw new ApplicationError("forbidden", "Deployment administrator required");
  }
}
