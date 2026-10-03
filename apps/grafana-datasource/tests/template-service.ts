import type { TemplateSrv } from "@grafana/runtime";

/** Boundary double: returns Grafana-style raw arrays or an explicit formatted scalar. */
export function templateService(values: Record<string, string | string[] | number>): TemplateSrv {
  return {
    getVariables: () => Object.keys(values).map((name) => ({ name, type: "query" })),
    replace: (text, scoped = {}, format) => text.replace(/\$(\w+)|\$\{([^}:]+)(?::([^}]+))?\}|\[\[([^\]:]+)(?::([^\]]+))?\]\]/g,
      (token, bare, braced, bracedFormat, bracketed, bracketedFormat) => {
        const name = bare ?? braced ?? bracketed;
        const value = scoped[name]?.value ?? values[name];
        if (value === undefined) return token;
        const explicitFormat = bracedFormat ?? bracketedFormat;
        if (!explicitFormat && typeof format === "function") return format(value);
        const formatter = explicitFormat ?? format;
        if (formatter === "json") return JSON.stringify(value);
        if (formatter === "text") return Array.isArray(value) ? value.join(" + ") : String(value);
        return Array.isArray(value) ? value.join(",") : String(value);
      }),
  };
}
