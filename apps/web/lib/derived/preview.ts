import "server-only";

/**
 * The draft side of derived execution: a not-yet-persisted draft resolved into
 * exactly the shape `buildDerivedQuery` consumes, plus the mapping from the
 * `preview` projection's columns back to the wire rows the authoring UI reads.
 *
 * Nothing here evaluates a formula. SQL already emitted the final value and the
 * missing-input flag; Node's only job is to name *why* a value is absent, which
 * is why `mapPreviewRows` inspects flags and never arithmetic.
 */

import { calculationSymbols } from "./calculations";
import { eq, inArray } from "drizzle-orm";

import type { Database } from "../db/client";
import {
  validateDraftAgainstSources,
  type ResolvedDerivedInput,
  type ResolvedDerivedMetricVersion,
  type SourceMetadata,
} from "../db/derived";
import type { DerivedFormulaNode, DerivedOutputDimension } from "../db/metadata-types";
import { metricDefinitions, metricDefinitionVersions } from "../db/schema";
import { validationError, type FieldErrors } from "../errors/application-error";
import { validateDerivedDraftShape, type DerivedDraftValidationMode, type DerivedMetricDraft } from "./draft";
import { minimumBucketSeconds, renderFormulaSummary, walkFormula } from "./formula";

/**
 * A draft has no identity yet, so the resolved version it produces carries the
 * nil UUID rather than a fabricated one. The SQL builder never binds these —
 * only the pinned per-input source ids reach the statement.
 */
const UNPERSISTED_ID = "00000000-0000-0000-0000-000000000000";

export type PreviewDiagnostic = { field: string; message: string };

/** The two questions a preview can ask. Alignment compiles no formula. */
export type DerivedPreviewStage = "alignment" | "calculation";

/** What alignment can honestly report: the driver's rows and each aligned input. */
export type DerivedAlignmentPreviewRow = {
  bucket: string;
  labels: Record<string, string>;
  inputs: { slot: number; value: number | null }[];
};

export type DerivedCalculationPreviewRow = DerivedAlignmentPreviewRow & {
  value: number | null;
  omissionReason: "missing_input" | "division_by_zero" | null;
};

async function loadDraftSources(
  database: Database,
  draft: DerivedMetricDraft,
): Promise<Map<string, SourceMetadata>> {
  const ids = [...new Set(draft.inputs.map((input) => input.sourceMetricVersionId))];
  if (!ids.length) return new Map();
  const rows = await database
    .select({
      metricVersionId: metricDefinitionVersions.id,
      definitionId: metricDefinitionVersions.definitionId,
      namespaceId: metricDefinitions.namespaceId,
      version: metricDefinitionVersions.version,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      labels: metricDefinitionVersions.labels,
      deletedAt: metricDefinitions.deletedAt,
    })
    .from(metricDefinitionVersions)
    .innerJoin(metricDefinitions, eq(metricDefinitions.id, metricDefinitionVersions.definitionId))
    .where(inArray(metricDefinitionVersions.id, ids));
  return new Map(rows.map((row) => [row.metricVersionId, row]));
}

/**
 * Every §12 diagnostic — the ones decidable from the draft alone and the ones
 * that need the pinned sources — flattened into one list. Never throws on a bad
 * draft: the wizard asks this question *about* drafts it knows are incomplete,
 * so an unusable draft is an answer, not an error.
 *
 * `mode` is required. The source-dependent half is identical in every mode;
 * only the draft-local half changes, and a caller that could silently fall
 * through to a preview mode would let an unconfirmed draft publish.
 */
export async function validateDraftUsing(
  database: Database,
  draft: DerivedMetricDraft,
  mode: DerivedDraftValidationMode,
): Promise<{ diagnostics: PreviewDiagnostic[]; formulaSummary: string; minimumGranularitySeconds: number }> {
  const sources = await loadDraftSources(database, draft);
  const merged: FieldErrors = { ...validateDerivedDraftShape(draft, mode) };
  for (const [field, messages] of Object.entries(validateDraftAgainstSources(draft, sources))) {
    merged[field] = [...(merged[field] ?? []), ...messages];
  }
  const diagnostics = Object.entries(merged).flatMap(([field, messages]) =>
    messages.map((message) => ({ field, message })),
  );

  let formulaSummary = "";
  try {
    formulaSummary = renderFormulaSummary(
      draft.formulaAst,
      new Map(calculationSymbols(draft).map((input) => [input.slot, input.alias])),
    );
  } catch {
    // A formula too broken to render is already in `diagnostics`; an empty
    // summary is the honest answer rather than a second failure mode.
  }

  const granularities = draft.inputs.map((input) => sources.get(input.sourceMetricVersionId)?.granularitySeconds);
  const usable = granularities.filter(
    (seconds): seconds is number => Number.isSafeInteger(seconds) && (seconds as number) > 0,
  );
  const minimumGranularitySeconds =
    usable.length && usable.length === draft.inputs.length ? minimumBucketSeconds(usable) : 0;

  return { diagnostics, formulaSummary, minimumGranularitySeconds };
}

/**
 * Resolve an *already validated* draft against its pinned sources. Callers must
 * run `validateDraftUsing` first; the throws here are the last structural
 * guards, not the diagnostic surface.
 */
export async function resolveDraftForPreviewUsing(
  database: Database,
  draft: DerivedMetricDraft,
): Promise<ResolvedDerivedMetricVersion> {
  const sources = await loadDraftSources(database, draft);
  const inputs: ResolvedDerivedInput[] = draft.inputs.map((input) => {
    const source = sources.get(input.sourceMetricVersionId);
    if (!source) throw validationError({ inputs: [`slot ${input.slot} pins a source version that does not exist`] });
    return {
      slot: input.slot,
      alias: input.alias,
      sourceDefinitionId: input.sourceDefinitionId,
      sourceMetricVersionId: input.sourceMetricVersionId,
      sourceDefinitionName: null,
      sourceMetricVersion: source.version,
      aggregation: input.aggregation,
      percentileLevel: input.percentileLevel,
      filters: input.filters,
      labelMappings: input.labelMappings,
      missingPolicy: input.missingPolicy,
      offsetSeconds: input.offsetSeconds,
      valueType: source.valueType,
      granularitySeconds: source.granularitySeconds,
      sourceLabels: source.labels,
    };
  });

  const outputDimensions: DerivedOutputDimension[] = draft.outputDimensions.map((dimension) => {
    if (dimension.driverSourceLabelName === null) {
      throw validationError({ outputDimensions: [`dimension ${dimension.name} has no driver label to preview`] });
    }
    return { id: dimension.id, name: dimension.name, driverSourceLabelName: dimension.driverSourceLabelName };
  });

  return {
    namespaceId: draft.namespaceId,
    definitionId: UNPERSISTED_ID,
    sourceVersionId: UNPERSISTED_ID,
    version: 0,
    driverSlot: draft.driverSlot,
    outputDimensions,
    formulaAst: draft.formulaAst,
    calculations: draft.calculations ?? [],
    outputUnit: draft.outputUnit,
    minimumGranularitySeconds: minimumBucketSeconds(inputs.map((input) => input.granularitySeconds)),
    dependencyStatus: { status: "current", issues: [] },
    inputs,
  };
}

/** One `JSONEachRow` object per non-blank line, exactly as ClickHouse emits it. */
export function parsePreviewJsonEachRow(body: string): Record<string, unknown>[] {
  return body
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function finiteOrNull(value: unknown): number | null {
  const numeric = typeof value === "string" ? Number(value) : value;
  return typeof numeric === "number" && Number.isFinite(numeric) ? numeric : null;
}

/**
 * Map a preview projection onto the wire rows.
 *
 * A null final value stays a ROW: the omission itself is what the operator came
 * to see, and dropping it would turn "this bucket produced nothing" into "this
 * bucket never existed".
 *
 * The alignment stage's SQL never emitted a `value` column, so it never invents
 * one — reporting `value: null` there would be indistinguishable from a real
 * omission and would quietly claim the formula ran.
 */
export function mapPreviewRows(
  version: ResolvedDerivedMetricVersion,
  rows: readonly Record<string, unknown>[],
  stage: "alignment",
): DerivedAlignmentPreviewRow[];
export function mapPreviewRows(
  version: ResolvedDerivedMetricVersion,
  rows: readonly Record<string, unknown>[],
  stage: "calculation",
): DerivedCalculationPreviewRow[];
export function mapPreviewRows(
  version: ResolvedDerivedMetricVersion,
  rows: readonly Record<string, unknown>[],
  stage: DerivedPreviewStage,
): DerivedAlignmentPreviewRow[] | DerivedCalculationPreviewRow[];
export function mapPreviewRows(
  version: ResolvedDerivedMetricVersion,
  rows: readonly Record<string, unknown>[],
  stage: DerivedPreviewStage,
): DerivedAlignmentPreviewRow[] | DerivedCalculationPreviewRow[] {
  const slots = [...version.inputs, ...(stage === "calculation" ? version.calculations ?? [] : [])].map((input) => input.slot).sort((a, b) => a - b);
  const base = (row: Record<string, unknown>): DerivedAlignmentPreviewRow => ({
    bucket: typeof row.bucket === "string" ? row.bucket : "",
    labels: (row.labels ?? {}) as Record<string, string>,
    inputs: slots.map((slot) => ({ slot, value: finiteOrNull(row[`input_${slot}_value`]) })),
  });
  if (stage === "alignment") return rows.map(base);

  let divides = false;
  walkFormula(version.formulaAst, (node: DerivedFormulaNode) => {
    if (node.kind === "binary" && node.op === "/") divides = true;
  });

  return rows.map((row) => {
    const value = finiteOrNull(row.value);
    const missing = row.missing_input !== undefined && row.missing_input !== null && Number(row.missing_input) !== 0;
    return {
      ...base(row),
      value,
      // Precedence, not recomputation: a missing input explains the omission
      // even when the formula also divides, and `/ nullIf(x, 0)` is the only
      // other way SQL can hand back NULL.
      omissionReason: missing ? "missing_input" : value === null && divides ? "division_by_zero" : null,
    };
  });
}
