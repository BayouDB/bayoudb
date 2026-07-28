import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { listDescriptorsUsing } from "@/lib/db/control-queries";
import { createDescriptorUsing } from "@/lib/db/descriptors";
import type { DescriptorSelector } from "@/lib/db/metadata-types";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { acceptSuggestionForAuthoringUsing } from "@/lib/recommendations/persistence";
import { optionalUuid, parseJsonObject, requiredString } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "descriptors:read");
    return { descriptors: await listDescriptorsUsing(getDb()) };
  });
}

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "descriptors:write", true);
    const body = await parseJsonObject(request);
    const suggestionId = optionalUuid(body.suggestionId, "suggestionId");
    if (suggestionId) await authorizeControlRequest(request, "suggestions:write", true);
    if (!Array.isArray(body.selectors)) throw validationError({ selectors: ["must be a non-empty array"] });
    const database = getDb();
    const result = await createDescriptorUsing(database, {
      name: requiredString(body.name, "name"),
      selectors: body.selectors as DescriptorSelector[],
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
