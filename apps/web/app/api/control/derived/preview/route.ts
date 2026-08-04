import { authorizeControlRequest } from "@/lib/auth/request";
import { DERIVED_CLICKHOUSE_BUDGET, executeClickHouseQuery } from "@/lib/clickhouse/client";
import { getDb } from "@/lib/db/client";
import { parseDerivedMetricDraft, parseDerivedPreviewQuery } from "@/lib/derived/draft";
import {
  mapPreviewRows,
  parsePreviewJsonEachRow,
  resolveDraftForPreviewUsing,
  validateDraftUsing,
  type DerivedPreviewStage,
} from "@/lib/derived/preview";
import { validationError, type FieldErrors } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { buildDerivedQuery } from "@/lib/query/derived-sql";
import { parseJsonObject } from "@/lib/validation/request";

/**
 * Preview runs the *production* builder against an unpersisted draft, once.
 * Nothing is written, no separate input series is fetched, and no arithmetic
 * happens here — the projection already carries each raw input value, and for
 * the calculation stage the missing-input flag beside the final value.
 *
 * `stage` is required and has no default. The two stages ask genuinely
 * different questions and are validated by different rules: alignment executes
 * no formula and therefore accepts a draft that has none, while calculation
 * demands a complete AST. A default would silently pick one of them and hand
 * back a validation failure for the other.
 */
export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    if (body.stage !== "alignment" && body.stage !== "calculation") {
      throw validationError({ stage: ["must be alignment or calculation"] });
    }
    const stage = body.stage as DerivedPreviewStage;
    const draft = parseDerivedMetricDraft(body.draft);
    const query = parseDerivedPreviewQuery(body.query);

    const database = getDb();
    const { diagnostics } = await validateDraftUsing(
      database,
      draft,
      stage === "alignment" ? "alignment_preview" : "calculation_preview",
    );
    if (diagnostics.length) {
      const fields: FieldErrors = {};
      for (const diagnostic of diagnostics) (fields[diagnostic.field] ??= []).push(diagnostic.message);
      throw validationError(fields);
    }

    const version = await resolveDraftForPreviewUsing(database, draft);
    const built = buildDerivedQuery(
      version,
      {
        namespaceId: version.namespaceId,
        definitionId: version.definitionId,
        version: { mode: "current" },
        ...query,
      },
      stage === "alignment" ? "alignment_preview" : "preview",
    );
    const raw = parsePreviewJsonEachRow(
      await executeClickHouseQuery(built.sql, built.parameters, undefined, DERIVED_CLICKHOUSE_BUDGET),
    );
    // The builder asks for one row past the limit precisely so truncation is
    // detectable; a silently clipped preview would misstate coverage.
    if (raw.length > query.pointLimit) {
      throw validationError({ pointLimit: [`the selected range produces more than ${query.pointLimit} preview rows`] });
    }

    const rows = mapPreviewRows(version, raw, stage);
    const series = new Set(rows.map((row) => JSON.stringify(row.labels)));
    if (series.size > query.seriesLimit) {
      throw validationError({ seriesLimit: [`the selected range produces more than ${query.seriesLimit} series`] });
    }

    const columns = [...version.inputs]
      .sort((left, right) => left.slot - right.slot)
      .map((input) => ({
        slot: input.slot,
        alias: input.alias,
        // The driver owns the row set, so alignment is not a question it can be
        // asked: it maps every dimension by construction.
        alignmentByDimension:
          input.slot === version.driverSlot
            ? {}
            : Object.fromEntries(
              version.outputDimensions.map((dimension) => [
                dimension.name,
                input.labelMappings.some((mapping) => mapping.outputDimensionId === dimension.id)
                  ? ("match" as const)
                  : ("broadcast" as const),
              ]),
            ),
      }));

    const byInput: Record<string, { presentRows: number; totalDriverRows: number }> = {};
    for (const column of columns) {
      byInput[String(column.slot)] = {
        presentRows: rows.filter((row) => row.inputs.some((input) => input.slot === column.slot && input.value !== null)).length,
        totalDriverRows: rows.length,
      };
    }

    // Counts within the selected range only. A global estimate would need a
    // second, unbounded scan to say something the operator did not ask about.
    if (stage === "alignment") {
      return { stage, columns, rows, coverage: { driverRows: rows.length, byInput } };
    }
    return {
      stage,
      columns,
      rows,
      coverage: {
        driverRows: rows.length,
        // `stage === "calculation"` narrows the overload's return, so `value`
        // is present here and nowhere else.
        outputRows: (rows as { value: number | null }[]).filter((row) => row.value !== null).length,
        byInput,
      },
    };
  });
}
