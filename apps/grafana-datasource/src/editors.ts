import React from "react";

import type { BayouFilter, BayouOptions, BayouQuery, BayouSecureOptions } from "./types";

type QueryEditorProps = { query: BayouQuery; onChange(query: BayouQuery): void; onRunQuery(): void };
type ConfigEditorProps = {
  options: { jsonData: BayouOptions; secureJsonData?: BayouSecureOptions; secureJsonFields?: { queryKey?: boolean } };
  onOptionsChange(options: ConfigEditorProps["options"]): void;
};
type InputEvent = { target: { value: string } };

const input = (label: string, value: string, onChange: (value: string) => void, options: Record<string, unknown> = {}) =>
  React.createElement("label", { style: { display: "grid", gap: 4 } }, label,
    React.createElement("input", { ...options, value, onChange: (event: InputEvent) => onChange(event.target.value) }));

export function QueryEditor({ query, onChange, onRunQuery }: QueryEditorProps) {
  const patch = (changes: Partial<BayouQuery>) => { onChange({ ...query, ...changes }); onRunQuery(); };
  const filterJson = JSON.stringify(query.filters ?? []);
  const version = query.version ?? { mode: "current" };
  return React.createElement("div", { style: { display: "grid", gridTemplateColumns: "repeat(2,minmax(220px,1fr))", gap: 12, padding: 8 } },
    input("Logical definition UUID", query.definitionId ?? "", (definitionId) => patch({ definitionId }), { placeholder: "UUID" }),
    React.createElement("label", { style: { display: "grid", gap: 4 } }, "Version",
      React.createElement("select", { value: version.mode, onChange: (event: InputEvent) => {
        const mode = event.target.value as "current" | "number" | "all";
        patch({ version: mode === "number" ? { mode, number: version.mode === "number" ? version.number : 1 } : { mode } });
      } }, ["current", "number", "all"].map((mode) => React.createElement("option", { key: mode, value: mode }, mode === "number" ? "Specific version" : mode === "all" ? "All live history" : "Current")))),
    ...(version.mode === "number" ? [input("Version number", String(version.number), (value) => patch({ version: { mode: "number", number: Number(value) } }), { type: "number", min: 1, step: 1 })] : []),
    React.createElement("label", { style: { display: "grid", gap: 4 } }, "Aggregation",
      React.createElement("select", { value: query.aggregation?.kind ?? "sum", onChange: (event: InputEvent) => {
        const kind = event.target.value;
        patch({ aggregation: kind === "percentiles" ? { kind, values: [0.5, 0.99] } : { kind } as BayouQuery["aggregation"] });
      } }, ["count", "min", "max", "sum", "avg", "percentiles", "approx_distinct"].map((kind) => React.createElement("option", { key: kind, value: kind }, kind)))),
    input("Output bucket seconds (blank = stored)", query.bucketSeconds?.toString() ?? "", (value) => patch({ bucketSeconds: value ? Number(value) : undefined }), { type: "number", min: 1 }),
    input("Group by labels (comma-separated)", (query.groupBy ?? []).join(","), (value) => patch({ groupBy: value.split(",").map((item) => item.trim()).filter(Boolean) })),
    input("Percentiles (comma-separated)", query.aggregation?.kind === "percentiles" ? query.aggregation.values.join(",") : "0.5,0.99", (value) => patch({ aggregation: { kind: "percentiles", values: value.split(",").map(Number).filter(Number.isFinite) } })),
    input("Filters (JSON array)", filterJson, (value) => { try { patch({ filters: JSON.parse(value) as BayouFilter[] }); } catch { /* keep the last valid query */ } }),
  );
}

export function ConfigEditor({ options, onOptionsChange }: ConfigEditorProps) {
  const jsonData = options.jsonData;
  const setJson = (changes: Partial<BayouOptions>) => onOptionsChange({ ...options, jsonData: { ...jsonData, ...changes } });
  return React.createElement("div", { style: { display: "grid", gap: 16, maxWidth: 720 } },
    React.createElement("p", null, "BayouDB origin is administrator-controlled at plugin build time and cannot be changed by datasource editors."),
    input("Health-check numeric definition UUID", jsonData.healthDefinitionId ?? "", (healthDefinitionId) => setJson({ healthDefinitionId })),
    input(options.secureJsonFields?.queryKey ? "Query key (configured; enter to replace)" : "Query key", "", (queryKey) => onOptionsChange({ ...options, secureJsonData: { ...options.secureJsonData, queryKey }, secureJsonFields: { ...options.secureJsonFields, queryKey: false } }), { type: "password", placeholder: "byq_…" }),
  );
}
