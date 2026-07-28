import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { listDescriptorsUsing } from "@/lib/db/control-queries";
import { createDescriptorUsing } from "@/lib/db/descriptors";
import type { DescriptorSelector } from "@/lib/db/metadata-types";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredString } from "@/lib/validation/request";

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
    if (!Array.isArray(body.selectors)) throw validationError({ selectors: ["must be a non-empty array"] });
    const result = await createDescriptorUsing(getDb(), {
      name: requiredString(body.name, "name"),
      selectors: body.selectors as DescriptorSelector[],
    });
    return result;
  });
}
