import type { QueryRequest } from "@/lib/query/contract";
import type { DescriptorSelector, KeyBindingEntry, RowSource, ScopedLabelDeclaration } from "@/lib/db/metadata-types";

import { ALL_CONTROL_PERMISSIONS, type ControlPermission } from "@/lib/auth/authorization";

/**
 * The client-side view of the control-plane API.
 *
 * These types mirror the server contracts deliberately rather than importing
 * them: `lib/clickhouse/*` and `lib/db/*` are `server-only`, and pulling them
 * into a client bundle would drag ClickHouse credentials' code path along with
 * them. The mirrors below are the wire shapes, nothing more.
 */

/**
 * One namespace as the console sees it. The counts are live definitions only, so
 * they are exactly what decides whether Delete can be offered.
 */
export type Namespace = {
  id: string;
  name: string;
  isDefault: boolean;
  revision: number;
  metricCount: number;
  derivedMetricCount: number;
};

export type DefinitionSummary = {
  id: string;
  name: string;
  /** Where this metric is filed. A reference always renders as `namespace/name`. */
  namespaceId: string;
  namespaceName: string;
  enabled: boolean;
  /**
   * Whether this metric takes its timestamp policy from its descriptors. Only
   * these are re-versioned when a descriptor default's source, path, or
   * encoding changes, so descriptor review can name them exactly instead of
   * warning about metrics that carry an explicit override.
   */
  inheritsTimestamp: boolean;
};
/**
 * One scheduling association on a definition. `keyBinding` is absent — never
 * null — when the association is unbound, which means every value on that
 * descriptor's index (docs/architecture/events.md § Index Bindings); the column it comes from is
 * SQL NULL.
 */
export type DefinitionAssociation = { id: string; name: string; enabled: boolean; keyBinding?: KeyBindingEntry[] };

export type Descriptor = {
  id: string;
  name: string;
  selectors: DescriptorSelector[];
  enabled: boolean;
  samplingEnabled: boolean;
  samplingTtlHours: number;
  revision: number;
  /** The default every inheriting metric on this descriptor evaluates with. Never null. */
  timestampSource: "wall_clock" | "field";
  timestampPath: string | null;
  timestampEncoding: "epoch_seconds" | "epoch_millis" | "iso8601" | null;
  timestampFailurePolicy: "wall_clock_fallback" | "reject_output" | null;
  definitions: DefinitionSummary[];
};

export type Definition = {
  id: string;
  namespaceId: string;
  namespaceName: string;
  name: string;
  description: string | null;
  enabled: boolean;
  revision: number;
  metricId: string;
  version: number;
  valueExpression: string;
  filterExpression: string | null;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  rowSource: RowSource;
  labels: ScopedLabelDeclaration[];
  /** `null` inherits the descriptor default; a value is a complete override. */
  timestampSource: "wall_clock" | "field" | null;
  timestampPath: string | null;
  timestampEncoding: "epoch_seconds" | "epoch_millis" | "iso8601" | null;
  timestampFailurePolicy: "wall_clock_fallback" | "reject_output" | null;
  descriptors: DefinitionAssociation[];
  schedulingStatus: "scheduled" | "unscheduled" | "disabled";
};

export type DefinitionActivity = {
  metricId: string;
  hasRows: boolean;
  rowCount: number;
  latestBucket: string | null;
};

export type IngestionKey = {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  revokedAt: string | null;
};

/** One distinct key combination in the event catalog. */
export type CatalogEntry = {
  /** `UInt128` as a decimal string; the catalog's identity. */
  keyHash: string;
  /** Key path -> JSON-encoded scalar (descriptor scope) or type name (shape scope). */
  keyValues: Record<string, string>;
  lastSeenAt: string;
  expiresAt: string;
  payloadBytes: number;
};

export type CatalogFacet = {
  path: string;
  values: Array<{ value: string; entries: number }>;
};

export type CatalogPage = {
  entries: CatalogEntry[];
  facets: CatalogFacet[];
  limit: number;
  /** More combinations exist than were returned. */
  truncated: boolean;
};

export type CatalogPayload = {
  keyHash: string;
  keyValues: Record<string, string>;
  sampledAt: string;
  expiresAt: string;
  payloadBase64: string;
};

export type UnmatchedSamplingConfig = {
  enabled: boolean;
  ttlHours: number;
  sampleScopeId: string;
  revision: number;
};

export type ZenDiagnostic = {
  code: string;
  section: "value" | "filter";
  start: number;
  end: number;
  message: string;
};

export type ZenEvaluateResult =
  | { outcome: "value"; kind: "string" | "number" | "boolean" | "object" | "array"; text: string }
  | { outcome: "values"; candidates: number; evaluated: number; missing: number; failed: number; kind: "number" | "string" | "mixed" | null; examples: string[] }
  | { outcome: "missing" }
  | { outcome: "invalid"; diagnostic: ZenDiagnostic }
  | { outcome: "error"; message: string }
  | { outcome: "event_error"; message: string }
  | { outcome: "row_source_error"; code: "array_source_missing" | "array_source_not_array" | "array_items_limit_exceeded"; message: string };

export type PreviewFailureCode =
  | "event_not_json"
  | "event_must_be_object"
  | "numeric_out_of_range"
  | "expression_invalid"
  | "array_source_missing"
  | "array_source_not_array"
  | "array_items_limit_exceeded"
  | "array_item_not_object"
  | "value_missing"
  | "filter_evaluation_error"
  | "filter_not_boolean"
  | "value_evaluation_error"
  | "value_not_numeric"
  | "value_not_string"
  | "numeric_not_representable"
  | "label_extraction_failed"
  | "timestamp_extraction_failed";

export type PreviewFailure = {
  code: PreviewFailureCode;
  section: "event" | "rowSource" | "filter" | "value" | "labels" | "timestamp";
  message: string;
};

export type PreviewRow =
  | {
      itemIndex: number | null;
      outcome: "emitted";
      value: { type: "numeric" | "string"; value: string };
      labels: Array<{ name: string; value: string }>;
    }
  | { itemIndex: number | null; outcome: "missed"; failure: PreviewFailure }
  | { itemIndex: number | null; outcome: "failed"; failure: PreviewFailure };

export type PreviewResult = {
  diagnostics: ZenDiagnostic[];
  filter: { outcome: "passed" | "skipped" | "error"; message?: string };
  rowSource: RowSource & { candidates: number };
  summary: { emitted: number; missed: number; failed: number };
  items: PreviewRow[];
  timestamp?: {
    resolvedUnixSeconds: number;
    bucketUnixSeconds: number;
    granularitySeconds: number;
    source: "wallClock" | "field" | "wallClockFallback";
  };
  failure?: PreviewFailure;
  truncated: boolean;
};

export type ApiError = {
  error?: {
    message?: string;
    fields?: Record<string, string[]>;
    code?: string;
    details?: Record<string, unknown>;
  };
};

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fields?: Record<string, string[]>,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: init?.body ? { "Content-Type": "application/json", ...init.headers } : init?.headers,
  });
  const body = (await response.json().catch(() => ({}))) as T & ApiError;
  if (!response.ok) {
    if (response.status === 401 && typeof window !== "undefined") {
      window.dispatchEvent(new Event("bayou:session-expired"));
    }
    throw new ApiRequestError(
      body.error?.message ?? `Request failed (${response.status})`,
      response.status,
      body.error?.fields,
      body.error?.code,
      body.error?.details,
    );
  }
  return body;
}

/** Decode a catalog payload for display. Base64 keeps JSON escaping bounded on the wire. */
export function decodePayload(payload: Pick<CatalogPayload, "payloadBase64">): string {
  return typeof window === "undefined"
    ? Buffer.from(payload.payloadBase64, "base64").toString("utf8")
    : new TextDecoder().decode(Uint8Array.from(atob(payload.payloadBase64), (c) => c.charCodeAt(0)));
}

/** `"checkout"` -> `checkout`, `42.5` -> `42.5`. Key values arrive JSON-encoded. */
export function keyValueText(encoded: string): string {
  try {
    const parsed: unknown = JSON.parse(encoded);
    return typeof parsed === "string" ? parsed : encoded;
  } catch {
    return encoded;
  }
}

export function catalogBase(scope: { kind: "descriptor"; descriptorId: string } | { kind: "unmatched" }): string {
  return scope.kind === "descriptor"
    ? `/api/control/descriptors/${scope.descriptorId}/catalog`
    : "/api/control/sampling/unmatched/catalog";
}

/**
 * The namespace lifecycle, in one place because the browser, create modal, and
 * routed management view all speak it and every one has to send the revision
 * the way the server expects.
 */
export const NAMESPACES_URL = "/api/control/namespaces";

export function listNamespacesRequest(signal?: AbortSignal): Promise<{ namespaces: Namespace[] }> {
  return api<{ namespaces: Namespace[] }>(NAMESPACES_URL, signal ? { signal } : undefined);
}

export function createNamespaceRequest(name: string): Promise<Namespace> {
  return api<Namespace>(NAMESPACES_URL, { method: "POST", body: JSON.stringify({ name }) });
}

export function renameNamespaceRequest(namespace: Pick<Namespace, "id" | "revision">, name: string): Promise<Namespace> {
  return api<Namespace>(`${NAMESPACES_URL}/${namespace.id}`, {
    method: "PATCH",
    body: JSON.stringify({ name, revision: namespace.revision }),
  });
}

export function deleteNamespaceRequest(
  namespace: Pick<Namespace, "id" | "revision">,
): Promise<{ namespaceId: string; revision: number }> {
  return api<{ namespaceId: string; revision: number }>(
    `${NAMESPACES_URL}/${namespace.id}?revision=${namespace.revision}`,
    { method: "DELETE" },
  );
}

/**
 * The canonical browser URL. Every navigation goes through this so `q` and the
 * selection can never drift out of the shape the server page parses back.
 */
export type MetricBrowserKindFilter = "all" | "metrics" | "derived";

export function metricBrowserUrl(state: {
  namespaceId: string;
  kind: MetricBrowserKindFilter;
  q?: string | null;
  selected?: string | null;
  notice?: "metric-created" | "equation-published" | null;
}): string {
  const parameters = new URLSearchParams({ namespace: state.namespaceId });
  if (state.kind !== "all") parameters.set("kind", state.kind);
  if (state.q) parameters.set("q", state.q);
  if (state.selected) parameters.set("selected", state.selected);
  if (state.notice) parameters.set("notice", state.notice);
  return `/metrics?${parameters.toString()}`;
}

export type MetricBrowserSourceKind = "metric" | "derived_metric";

/**
 * Build the one-hour preview request in the exact shape accepted by the
 * Query API. Keeping this pure request builder beside the other client wire
 * helpers lets tests exercise it without loading the Next navigation runtime.
 */
export function previewRequest(input: {
  namespaceId: string;
  sourceKind: MetricBrowserSourceKind;
  definitionId: string;
  bucketSeconds: number;
  valueType: "numeric" | "string";
  now: number;
}): QueryRequest {
  const to = new Date(input.now).toISOString();
  const from = new Date(input.now - 60 * 60 * 1000).toISOString();
  const shared = {
    namespaceId: input.namespaceId,
    from,
    to,
    bucketSeconds: input.bucketSeconds,
    groupBy: [],
    filters: [],
    seriesLimit: 5,
    pointLimit: 1000,
    excludeInProgress: true,
  };
  if (input.sourceKind === "derived_metric") {
    return {
      ...shared,
      source: { kind: "derived_metric", definitionId: input.definitionId, version: { mode: "current" } },
    };
  }
  return {
    ...shared,
    source: {
      kind: "metric",
      definitionId: input.definitionId,
      version: { mode: "current" },
      aggregation: { kind: input.valueType === "string" ? "approx_distinct" : "sum" },
    },
  };
}
export type RoleNamespaceAccess =
  | { kind: "all" }
  | { kind: "selected"; namespaceIds: string[] };

export type Role = {
  id: string;
  name: string;
  description: string | null;
  system: boolean;
  permissions: ControlPermission[];
  namespaceAccess: RoleNamespaceAccess;
  userCount: number;
  revision: number;
};

export type ManagedUser = {
  id: string;
  name: string;
  email: string;
  identityProviders: string[];
  roles: { id: string; name: string }[];
  status: "active" | "disabled" | "password_change_required";
  sessionCount: number;
  revision: number;
  createdAt: string | Date;
};

export { ALL_CONTROL_PERMISSIONS };
export type { ControlPermission };
export const ROLE_PERMISSION_LABELS: Record<ControlPermission, string> = {
  "descriptors:read": "View descriptors",
  "descriptors:write": "Manage descriptors",
  "definitions:read": "View metrics",
  "definitions:write": "Manage metrics",
  "namespaces:manage": "Manage namespaces",
  "ingestion_keys:read": "View ingestion keys",
  "ingestion_keys:write": "Manage ingestion keys",
  "validation:write": "Publish validation events",
  "descriptor_samples:read": "View descriptor samples",
  "unmatched_samples:read": "View unmatched samples",
  "sampling:write": "Manage sampling",
  "ai_settings:write": "Manage AI settings",
  "suggestions:read": "View suggestions",
  "suggestions:write": "Manage suggestions",
  "queries:read": "Query metrics",
};

export const NAMESPACE_PERMISSIONS: Record<ControlPermission, true | undefined> = {
  "definitions:read": true,
  "definitions:write": true,
  "queries:read": true,
  "descriptors:read": undefined,
  "descriptors:write": undefined,
  "namespaces:manage": undefined,
  "ingestion_keys:read": undefined,
  "ingestion_keys:write": undefined,
  "validation:write": undefined,
  "descriptor_samples:read": undefined,
  "unmatched_samples:read": undefined,
  "sampling:write": undefined,
  "ai_settings:write": undefined,
  "suggestions:read": undefined,
  "suggestions:write": undefined,
};

export function listRolesRequest(signal?: AbortSignal): Promise<{ roles: Role[] }> {
  return api<{ roles: Role[] }>("/api/control/roles", signal ? { signal } : undefined);
}

export function createRoleRequest(input: {
  name: string;
  description?: string;
  permissions: ControlPermission[];
  namespaceAccess: RoleNamespaceAccess;
}): Promise<Role> {
  return api<Role>("/api/control/roles", { method: "POST", body: JSON.stringify(input) });
}

export function updateRoleRequest(
  role: Pick<Role, "id" | "revision">,
  input: { name: string; description?: string; permissions: ControlPermission[]; namespaceAccess: RoleNamespaceAccess },
): Promise<Role> {
  return api<Role>(`/api/control/roles/${role.id}`, {
    method: "PATCH",
    body: JSON.stringify({ ...input, revision: role.revision }),
  });
}

export function deleteRoleRequest(role: Pick<Role, "id" | "revision">): Promise<{ id: string; deleted: true }> {
  return api<{ id: string; deleted: true }>(
    `/api/control/roles/${role.id}?revision=${encodeURIComponent(String(role.revision))}`,
    { method: "DELETE" },
  );
}

export function listUsersRequest(signal?: AbortSignal): Promise<{ users: ManagedUser[] }> {
  return api<{ users: ManagedUser[] }>("/api/control/users", signal ? { signal } : undefined);
}

export function createUserRequest(input: {
  name: string;
  email: string;
  temporaryPassword: string;
  requirePasswordChange: boolean;
  roleIds: string[];
}): Promise<ManagedUser> {
  return api<ManagedUser>("/api/control/users", { method: "POST", body: JSON.stringify(input) });
}

export function updateUserRolesRequest(
  user: Pick<ManagedUser, "id" | "revision">,
  roleIds: string[],
): Promise<{ id: string; revision: number }> {
  return api<{ id: string; revision: number }>(`/api/control/users/${user.id}`, {
    method: "PATCH",
    body: JSON.stringify({ revision: user.revision, roleIds }),
  });
}

export function updateUserStatusRequest(
  user: Pick<ManagedUser, "id" | "revision">,
  disabled: boolean,
): Promise<{ id: string; revision: number }> {
  return api<{ id: string; revision: number }>(`/api/control/users/${user.id}/status`, {
    method: "POST",
    body: JSON.stringify({ revision: user.revision, disabled }),
  });
}

export function resetUserPasswordRequest(
  user: Pick<ManagedUser, "id" | "revision">,
  temporaryPassword: string,
): Promise<{ id: string; revision: number; sessionGeneration: number }> {
  return api<{ id: string; revision: number; sessionGeneration: number }>(`/api/control/users/${user.id}/reset-password`, {
    method: "POST",
    body: JSON.stringify({ revision: user.revision, temporaryPassword }),
  });
}

export function revokeUserSessionsRequest(user: Pick<ManagedUser, "id">): Promise<{ id: string; sessionGeneration: number }> {
  return api<{ id: string; sessionGeneration: number }>(`/api/control/users/${user.id}/revoke-sessions`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}
