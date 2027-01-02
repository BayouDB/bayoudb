import { parseOffsetDuration } from "../../web/lib/query/offset";
import type { ScopedVars } from "@grafana/data";
import type { TemplateSrv } from "@grafana/runtime";
import type { BayouFilter, BayouQuery } from "./types";
import { bucketSeconds } from "./interval";

// Recognize Grafana's three reference forms; Grafana owns lookup and formatting.
const references = () => /\$(\w+)|\$\{([^}]+)\}|\[\[([^\]]+)\]\]/g;
export const hasTemplate = (value: string): boolean => references().test(value);
export const MAX_TEMPLATE_VALUES = 50;

export const isSelectorUuid = (value: string): boolean => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
export const canonicalSelectorId = (value: string): string => isSelectorUuid(value) ? value.toLowerCase() : value;

export class BayouTemplating {
  constructor(private readonly service: TemplateSrv, private readonly scopedVars: ScopedVars = {}) {}

  values(text: string, limit = MAX_TEMPLATE_VALUES): string[] {
    let choices: Array<Record<string, string>> = [{}];
    for (const token of new Set(Array.from(text.matchAll(references()), (match) => match[0]))) {
      let captured: string[] | undefined;
      const formatted = this.service.replace(token, this.scopedVars, (value: string | string[] | number) => {
        captured = (Array.isArray(value) ? value : [value]).map(String);
        return "";
      });
      // An explicit format or custom All value bypasses the default formatter.
      const replacements = [...new Set(captured ?? (formatted === token ? [] : [formatted]))];
      if (!captured && formatted === token) throw new Error(`Unresolved dashboard variable ${token}`);
      if (!replacements.length) throw new Error(`Dashboard variable ${token} has no selected values`);
      const next: Array<Record<string, string>> = [];
      for (const choice of choices) for (const replacement of replacements) {
        next.push({ ...choice, [token]: replacement });
        if (next.length > limit) throw new Error(`Template expands to more than ${limit} values`);
      }
      choices = next;
    }
    // Substitute once into the original text, never into a selected label value.
    return [...new Set(choices.map((choice) => text.replace(references(), (token) => choice[token]!)))];
  }

  scalar(value: string): string {
    const values = this.values(value, 1);
    if (values.length !== 1) throw new Error("Choose one value for this field");
    return values[0]!;
  }

  selectorId(value: string): string {
    return canonicalSelectorId(this.scalar(value));
  }

  list(values: string[], limit = MAX_TEMPLATE_VALUES): string[] {
    const result = [...new Set(values.flatMap((value) => this.values(value, limit)))];
    if (result.length > limit) throw new Error(`Template expands to more than ${limit} values`);
    return result;
  }

  filters(filters: BayouFilter[] = []): BayouFilter[] {
    return filters.map((filter) => {
      if (!filter.values.length) return { ...filter, values: [] };
      const label = this.scalar(filter.label);
      if (!label) throw new Error(`Filter label${filter.label ? ` ${filter.label}` : ""} must not be empty`);
      return { ...filter, label, values: this.list(filter.values) };
    });
  }

  expression(expression: string): string {
    return expression.replace(references(), (token) => {
      const value = this.scalar(token).trim();
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value))) {
        throw new Error(`${token}: formula variables must contain one finite number`);
      }
      return `(${value})`;
    });
  }

  query(target: BayouQuery): BayouQuery {
    const offset = (value: number | string | undefined) => parseOffsetDuration(typeof value === "string" ? this.scalar(value) : value);
    const scoped = { ...target, offsetSeconds: target.sourceKind === "analysis" ? undefined : offset(target.offsetSeconds), namespaceId: target.namespaceId === undefined ? undefined : this.selectorId(target.namespaceId) };
    const interval = (value: number | string | undefined) => target.timeMode === "range" ? undefined
      : bucketSeconds(typeof value === "string" ? this.scalar(value) : value);
    // Switching editor modes retains the other mode's draft. Only the active
    // query may resolve variables or fail validation.
    if (target.sourceKind === "analysis") {
      return { ...scoped, analysis: target.analysis && { ...target.analysis,
        operation: target.analysis.operation.kind === "set" && target.analysis.operation.identityDomain !== undefined ? { ...target.analysis.operation, identityDomain: this.scalar(target.analysis.operation.identityDomain) } : target.analysis.operation,
        bucketSeconds: interval(target.analysis.bucketSeconds),
        name: target.analysis.name === undefined ? undefined : this.service.replace(target.analysis.name, this.scopedVars, "text"),
        inputs: target.analysis.inputs.map(input => ({ ...input, offsetSeconds: offset(input.offsetSeconds),
          definitionId: input.definitionId === undefined ? undefined : this.selectorId(input.definitionId),
          filters: this.filters(input.filters), groupBy: this.list(input.groupBy) })),
      } };
    }
    if (target.sourceKind === "inline_equation") {
      return { ...scoped, equation: target.equation && {
        ...target.equation,
        bucketSeconds: interval(target.equation.bucketSeconds),
        expression: this.expression(target.equation.expression),
        name: target.equation.name === undefined ? undefined : this.service.replace(target.equation.name, this.scopedVars, "text"),
        inputs: target.equation.inputs.map((input) => ({ ...input, offsetSeconds: offset(input.offsetSeconds),
          definitionId: input.definitionId === undefined ? undefined : this.selectorId(input.definitionId),
          filters: this.filters(input.filters), groupBy: this.list(input.groupBy) })),
      } };
    }
    return {
      ...scoped,
      bucketSeconds: interval(target.bucketSeconds),
      definitionId: target.definitionId === undefined ? undefined : this.selectorId(target.definitionId),
      filters: target.filters && this.filters(target.filters),
      groupBy: target.sourceKind === "derived_metric" && target.groupBy ? this.list(target.groupBy) : target.groupBy,
      aggregations: target.sourceKind === "derived_metric" ? target.aggregations : target.aggregations?.map((aggregation) => ({ ...aggregation,
        groupBy: aggregation.groupBy && this.list(aggregation.groupBy) })),
    };
  }
}
