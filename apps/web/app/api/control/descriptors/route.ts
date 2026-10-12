import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { listDescriptorsUsing } from "@/lib/db/control-queries";
import { createDescriptorUsing } from "@/lib/db/descriptors";
import type { DescriptorSelector } from "@/lib/db/metadata-types";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseTimestampSource } from "@/lib/validation/timestamp-source";
import { parseJsonObject, requiredString } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      requirePermission(principal, "descriptors:read");
      return { descriptors: await listDescriptorsUsing(getDb()) };
    });
  });
}

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requirePermission(principal, "descriptors:write");
      const body = await parseJsonObject(request);
      if (!Array.isArray(body.selectors)) throw validationError({ selectors: ["must be a non-empty array"] });
      const database = getDb();
      const result = await createDescriptorUsing(database, {
        name: requiredString(body.name, "name"),
        selectors: body.selectors as DescriptorSelector[],
        archiveRetentionHours: body.archiveRetentionHours as number | null | undefined,
        // Required even though the wizard preselects arrival time: a descriptor
        // that omitted its default would leave every inheriting metric
        // unresolvable, so the omission is a validation error rather than a
        // silently applied fallback.
        timestampSource: parseTimestampSource(body.timestampSource, { nullable: false }),
      });
      return result;
    });
  });
}
