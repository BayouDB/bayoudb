import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { descriptors } from "@/lib/db/schema";
import { effectiveTimestampSource, timestampSourceFromColumns } from "@/lib/db/timestamps";
import type { TimestampSource } from "@/lib/db/metadata-types";
import { parseDefinitionDraft } from "@/lib/definitions/draft";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";
import { previewDefinition } from "@/lib/zen/preview";
import { and, inArray, isNull } from "drizzle-orm";

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    if (typeof body.eventJson !== "string") throw validationError({ eventJson: ["must be JSON text"] });
    const draft = parseDefinitionDraft(body.draft);

    // Preview resolves inheritance exactly as the snapshot does, through the
    // same helper and with the same authoring errors, so what the browser is
    // shown is what the deployed metric will produce. It never substitutes a
    // fallback of its own.
    const timestampSource = draft.timestampSource ?? await inheritedTimestampSource(draft.descriptors.map(({ descriptorId }) => descriptorId));
    return previewDefinition({ ...draft, timestampSource }, body.eventJson);
  });
}

async function inheritedTimestampSource(descriptorIds: readonly string[]): Promise<TimestampSource> {
  const rows = descriptorIds.length
    ? await getDb()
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
      timestampSource: ["Select an override because the chosen descriptors have different timestamp defaults."],
    });
  }
  if (resolved === null) {
    throw validationError({
      timestampSource: ["Select a descriptor or an explicit timestamp source to preview."],
    });
  }
  return resolved;
}
