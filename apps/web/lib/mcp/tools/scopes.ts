export const MCP_TOOL_SCOPES = {
  get_catalog_operator_guide: "definitions:read",
  list_namespaces: "definitions:read",
  list_metrics: "queries:read",
  get_metric: "definitions:read",
  list_metric_versions: "queries:read",
  query_metric: "queries:read",
  list_descriptors: "descriptors:read",
  discover_events: null,
  get_event: null,
  get_sampling_settings: null,
  preview_base_metric: "definitions:write",
  publish_validation_event: "validation:write",
  create_base_metric: "definitions:write",
  update_base_metric: "definitions:write",
  set_base_metric_enabled: "definitions:write",
  preview_derived_metric: "definitions:write",
  create_derived_metric: "definitions:write",
  update_derived_metric: "definitions:write",
  review_derived_metric_sources: "definitions:write",
  set_derived_metric_enabled: "definitions:write",
  create_namespace: "definitions:write",
  rename_namespace: "definitions:write",
  create_descriptor: "descriptors:write",
  update_descriptor: "descriptors:write",
  set_descriptor_enabled: "descriptors:write",
  set_descriptor_sampling: "sampling:write",
  set_unmatched_sampling: "sampling:write",
} as const;

export type McpToolName = keyof typeof MCP_TOOL_SCOPES;

export function requiredMcpToolScope(
  toolName: unknown,
  input: unknown,
): string | null {
  if (typeof toolName !== "string" || !(toolName in MCP_TOOL_SCOPES)) return null;
  const configured = MCP_TOOL_SCOPES[toolName as McpToolName];
  if (configured !== null) return configured;
  const scope = input && typeof input === "object"
    ? (input as { scope?: { kind?: unknown } }).scope
    : undefined;
  const kind = scope?.kind;
  if (
    toolName === "discover_events"
    || toolName === "get_event"
    || toolName === "get_sampling_settings"
  ) {
    return kind === "descriptor"
      ? "descriptor_samples:read"
      : kind === "unmatched"
        ? "unmatched_samples:read"
        : null;
  }
  return null;
}
