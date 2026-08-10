import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { listDescriptorsUsing } from "@/lib/db/control-queries";
import { createDescriptorUsing } from "@/lib/db/descriptors";
import type { DescriptorSelector } from "@/lib/db/metadata-types";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { acceptSuggestionForAuthoringUsing } from "@/lib/recommendations/persistence";
import { parseTimestampSource } from "@/lib/validation/timestamp-source";
import { optionalUuid, parseJsonObject, requiredString } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request);
    requirePermission(principal, "descriptors:read");
    return { descriptors: await listDescriptorsUsing(getDb()) };
  });
}

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    requirePermission(principal, "descriptors:write");
    const body = await parseJsonObject(request);
    const suggestionId = optionalUuid(body.suggestionId, "suggestionId");
    if (suggestionId) requirePermission(principal, "suggestions:write");
    if (!Array.isArray(body.selectors)) throw validationError({ selectors: ["must be a non-empty array"] });
    const database = getDb();
    const result = await createDescriptorUsing(database, {
      name: requiredString(body.name, "name"),
      selectors: body.selectors as DescriptorSelector[],
      // Required even though the wizard preselects arrival time: a descriptor
      // that omitted its default would leave every inheriting metric
      // unresolvable, so the omission is a validation error rather than a
      // silently applied fallback.
      timestampSource: parseTimestampSource(body.timestampSource, { nullable: false }),
    }, suggestionId ? async (tx, validated) => {
      await acceptSuggestionForAuthoringUsing(tx, suggestionId, {
        kind: "descriptor",
        name: validated.name,
        selectors: validated.selectors,
      });
    } : undefined);
    return { ...result, ...(suggestionId ? { suggestionTransition: "accepted" as const } : {}) };
  });
}
