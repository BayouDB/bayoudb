import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { editDescriptorUsing, setDescriptorEnabledUsing, softDeleteDescriptorUsing } from "@/lib/db/descriptors";
import type { DescriptorSelector } from "@/lib/db/metadata-types";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision, requiredString } from "@/lib/validation/request";
import { parseTimestampSource } from "@/lib/validation/timestamp-source";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requirePermission(principal, "descriptors:write");
      const body = await parseJsonObject(request);
      const { id } = await context.params;
      const revision = requiredRevision(body.revision);
      if (typeof body.enabled === "boolean" && body.name === undefined && body.selectors === undefined && body.timestampSource === undefined) {
        return setDescriptorEnabledUsing(getDb(), id, body.enabled, revision);
      }
      if (body.enabled !== undefined) {
        throw validationError({ enabled: ["enable or disable in a separate request"] });
      }
      if (!Array.isArray(body.selectors)) throw validationError({ selectors: ["must be a non-empty array"] });
      return editDescriptorUsing(getDb(), id, {
        name: requiredString(body.name, "name"),
        selectors: body.selectors as DescriptorSelector[],
        archiveRetentionHours: body.archiveRetentionHours as number | null | undefined,
        timestampSource: parseTimestampSource(body.timestampSource, { nullable: false }),
      }, revision);
    });
  });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requirePermission(principal, "descriptors:write");
      const revision = requiredRevision(Number(new URL(request.url).searchParams.get("revision")));
      const { id } = await context.params;
      return softDeleteDescriptorUsing(getDb(), id, revision);
    });
  });
}
