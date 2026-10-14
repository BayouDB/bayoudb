import "server-only";

import { and, inArray, isNull } from "drizzle-orm";

import { getDb, type Database } from "../db/client";
import type { TimestampSource } from "../db/metadata-types";
import { descriptors } from "../db/schema";
import { effectiveTimestampSource, timestampSourceFromColumns } from "../db/timestamps";
import { validationError } from "../errors/application-error";
import { parseRowSource } from "../validation/row-source";
import { evaluateZenReadout } from "../zen/evaluate";
import { previewDefinition } from "../zen/preview";
import { parseDefinitionDraft } from "./draft";

async function inheritedTimestampSourceUsing(
  database: Database,
  descriptorIds: readonly string[],
): Promise<TimestampSource> {
  const rows = descriptorIds.length
    ? await database
      .select({
        id: descriptors.id,
        timestampSource: descriptors.timestampSource,
        timestampPath: descriptors.timestampPath,
        timestampEncoding: descriptors.timestampEncoding,
        timestampFailurePolicy: descriptors.timestampFailurePolicy,
      })
      .from(descriptors)
      .where(and(inArray(descriptors.id, [...descriptorIds]), isNull(descriptors.deletedAt)))
    : [];

  const defaults = rows.map((row) => {
    const policy = timestampSourceFromColumns(row, `descriptor ${row.id}`);
    if (policy === null) throw new Error(`descriptor ${row.id} has no timestamp default`);
    return policy;
  });

  let resolved: TimestampSource | null;
  try {
    resolved = effectiveTimestampSource(null, defaults);
  } catch {
    throw validationError({
      timestampSource: [
        "Select an override because the chosen descriptors have different timestamp defaults.",
      ],
    });
  }
  if (resolved === null) {
    throw validationError({
      timestampSource: ["Select a descriptor or an explicit timestamp source to preview."],
    });
  }
  return resolved;
}

export async function previewBaseMetricUsing(
  database: Database,
  input: { draft: unknown; eventJson: unknown },
) {
  if (typeof input.eventJson !== "string") {
    throw validationError({ eventJson: ["must be JSON text"] });
  }
  const draft = parseDefinitionDraft(input.draft);
  const timestampSource = draft.timestampSource
    ?? await inheritedTimestampSourceUsing(
      database,
      draft.descriptors.map(({ descriptorId }) => descriptorId),
    );
  return previewDefinition({ ...draft, timestampSource }, input.eventJson);
}

export function previewBaseMetric(input: { draft: unknown; eventJson: unknown }) {
  return previewBaseMetricUsing(getDb(), input);
}

export function evaluateBaseMetricExpression(input: {
  expression: unknown;
  eventJson: unknown;
  section: unknown;
  rowSource: unknown;
}) {
  if (typeof input.eventJson !== "string") {
    throw validationError({ eventJson: ["must be JSON text"] });
  }
  if (!input.rowSource || typeof input.rowSource !== "object" || Array.isArray(input.rowSource)) {
    throw validationError({ rowSource: ["must be an event or array row source"] });
  }
  const rowSource = parseRowSource(input.rowSource);
  if (input.section !== "filter" && input.section !== "value" && input.section !== "rowSource") {
    throw validationError({ section: ["must be value, filter, or rowSource"] });
  }
  const section = input.section;
  if (section !== "value" || rowSource.kind === "event") {
    return evaluateZenReadout(
      typeof input.expression === "string" ? input.expression : "",
      input.eventJson,
      section,
      { kind: "event" },
    );
  }
  return evaluateZenReadout(
    typeof input.expression === "string" ? input.expression : "",
    input.eventJson,
    "value",
    rowSource,
  );
}
