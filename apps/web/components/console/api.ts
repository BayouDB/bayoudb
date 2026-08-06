import type { DescriptorSelector, KeyBindingEntry, LabelDeclaration } from "@/lib/db/metadata-types";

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
  labels: LabelDeclaration[];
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
  | { outcome: "value"; kind: string; text: string }
  | { outcome: "missing" }
  | { outcome: "invalid"; diagnostic: ZenDiagnostic }
  | { outcome: "error"; message: string }
  | { outcome: "event_error"; message: string };

export type PreviewResult = {
  filter: { outcome: string };
  extraction: {
    value: { value: string; type: string };
    labels: Array<{ name: string; value: string }>;
    timestamp: { value: string; source: string };
    bucket: { value: string; granularitySeconds: number };
  } | null;
  failure: { message: string } | null;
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
