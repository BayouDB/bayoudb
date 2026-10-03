import React from "react";
import type { BayouDataSource } from "./datasource";
import { Dropdown, FilterValues } from "./editors";
import type { BayouDefinitionMetadata, BayouNamespaceSummary, BayouVariableQuery } from "./types";

const h = React.createElement;
const kinds = [
  { value: "namespaces", label: "Namespaces" },
  { value: "metrics", label: "Metrics" },
  { value: "derived_metrics", label: "Saved equations" },
  { value: "labels", label: "Label names" },
  { value: "label_values", label: "Label values" },
];

export function VariableQueryEditor({ query: saved, datasource, onChange }: {
  query: BayouVariableQuery;
  datasource: BayouDataSource;
  onChange(query: BayouVariableQuery): void;
}) {
  const query = { ...saved, refId: saved.refId ?? "variable", queryType: saved.queryType ?? "namespaces" };
  const [namespaces, setNamespaces] = React.useState<BayouNamespaceSummary[]>([]);
  const [definitions, setDefinitions] = React.useState<BayouDefinitionMetadata[]>([]);
  const [error, setError] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const variables = datasource.templateOptions();
  let namespaceId = "";
  let definitionId = "";
  try {
    namespaceId = datasource.resolveTemplate(query.namespaceId ?? "");
    definitionId = datasource.resolveTemplate(query.definitionId ?? "");
  } catch { /* The query runner reports unresolved selections. Keep editing available. */ }
  React.useEffect(() => {
    let cancelled = false;
    setError("");
    setLoading(true);
    setDefinitions([]);
    void Promise.all([datasource.getNamespaces(), namespaceId ? datasource.getQueryDefinitions(namespaceId) : Promise.resolve([])])
      .then(([nextNamespaces, nextDefinitions]) => { if (!cancelled) { setNamespaces(nextNamespaces); setDefinitions(nextDefinitions); } })
      .catch((cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : "Discovery failed"); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [datasource, namespaceId]);
  const patch = (changes: Partial<BayouVariableQuery>) => onChange({ ...query, ...changes });
  const definition = definitions.find((item) => item.definitionId === definitionId);
  const labels = definition?.kind === "derived_metric" ? definition.dimensions :
    definition?.versions.find((version) => version.version === definition.currentVersion)?.labels ?? [];
  const needsDefinition = query.queryType === "labels" || query.queryType === "label_values";
  const filters = query.filters ?? [];
  return h("div", { style: { display: "grid", gap: 12 }, "data-testid": "bayou-variable-editor" },
    h(Dropdown, { id: "bayou-variable-type", label: "Query type", inline: true, options: kinds, value: query.queryType,
      onChange: (option) => patch({ queryType: option.value as BayouVariableQuery["queryType"] }) }),
    query.queryType !== "namespaces" ? h(Dropdown, { id: "bayou-variable-namespace", label: "Namespace", inline: true,
      options: [...namespaces.map(({ id, name }) => ({ value: id, label: name })), ...variables], value: query.namespaceId ?? null,
      createCustomValue: true, loading, placeholder: "Choose a namespace or $variable", width: 40,
      onChange: (option) => patch({ namespaceId: option.value }) }) : null,
    needsDefinition ? h(Dropdown, { id: "bayou-variable-source-kind", label: "Source", inline: true,
      options: [{ value: "metric", label: "Metric" }, { value: "derived_metric", label: "Saved equation" }], value: query.sourceKind ?? "metric",
      onChange: (option) => patch({ sourceKind: option.value as "metric" | "derived_metric", definitionId: undefined, label: undefined, filters: [] }) }) : null,
    needsDefinition ? h(Dropdown, { id: "bayou-variable-definition", label: "Metric", inline: true,
      options: [...definitions.filter((item) => item.kind === (query.sourceKind ?? "metric")).map((item) => ({ value: item.definitionId, label: item.name })), ...variables],
      value: query.definitionId ?? null, createCustomValue: true, loading, placeholder: "Choose a metric or $variable", width: 40,
      onChange: (option) => patch({ definitionId: option.value }) }) : null,
    query.queryType === "label_values" ? h(Dropdown, { id: "bayou-variable-label", label: "Label", inline: true,
      options: [...labels.map(({ name }) => ({ value: name, label: name })), ...variables], value: query.label ?? null, createCustomValue: true,
      onChange: (option) => patch({ label: option.value }) }) : null,
    query.queryType === "label_values" ? h("div", { style: { display: "grid", gap: 8 } },
      ...filters.map((filter, index) => {
        const change = (changes: Partial<typeof filter>) => patch({ filters: filters.map((item, at) => at === index ? { ...item, ...changes } : item) });
        return h("div", { key: index, style: { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" } },
          h(Dropdown, { id: `bayou-variable-filter-${index}`, label: "Filter label", options: labels.map(({ name }) => ({ value: name, label: name })),
            value: filter.label, createCustomValue: true, onChange: (option) => change({ label: option.value }) }),
          h(Dropdown, { id: `bayou-variable-op-${index}`, label: "Filter operator", options: [{ value: "in", label: "in" }, { value: "not_in", label: "not in" }],
            value: filter.op, onChange: (option) => change({ op: option.value as "in" | "not_in" }) }),
          h(FilterValues, { id: `bayou-variable-values-${index}`, label: "Variable filter value", values: filter.values, discovered: [], loading: false,
            templateOptions: variables, onChange: (values) => change({ values }), onRetry: () => {} }),
          h("button", { type: "button", "aria-label": `Remove variable filter ${index + 1}`, onClick: () => patch({ filters: filters.filter((_, at) => at !== index) }) }, "Remove"));
      }),
      h("button", { type: "button", style: { width: "fit-content" }, onClick: () => patch({ filters: [...filters, { label: labels[0]?.name ?? "", op: "in", values: [] }] }) }, "+ filter"),
      h("p", null, "Values use the dashboard time range and current metric version. Add filters such as region in $region to chain variables. Choose On time range change for time-sensitive lists.")) : null,
    error ? h("p", { role: "alert" }, error) : null,
    h("p", null, "Use $variable in panel selectors or filters. Namespace and metric variables return IDs with readable names; select one value. Label values support Multi-value and Include All; leave Custom all value blank."));
}
