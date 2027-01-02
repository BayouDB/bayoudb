import { bindBayouQL, type BayouQLBindingContext } from "./bind";
import { parseBayouQL, type BayouQLResult } from "./syntax";
import type { BayouQuery } from "../types";

export { bindBayouQL, type BayouQLBindingContext, type BayouQLCatalog } from "./bind";
export { formatBayouQL, normalizeBayouQLTarget, type BayouQLFormatOptions } from "./format";
export { MAX_BAYOUQL_LENGTH, MAX_METRIC_FUNCTIONS, parseBayouQL, type BayouQLAst, type BayouQLDiagnostic, type BayouQLResult, type BayouQLSpan } from "./syntax";

export async function compileBayouQL(text: string, context: BayouQLBindingContext): Promise<BayouQLResult<BayouQuery>> {
  const parsed = parseBayouQL(text);
  return parsed.ok ? bindBayouQL(parsed.value, context) : parsed;
}
