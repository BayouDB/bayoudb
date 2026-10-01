import { parseJsonObject } from "@/lib/validation/request";
import { authenticateControlRequest } from "@/lib/auth/request";
import {
  createOrganizationUsing,
  listOrganizations,
} from "@/lib/auth/organizations";
import { getSystemDb } from "@/lib/db/client";
import { controlHandler } from "@/lib/errors/http";
export function GET(request: Request) {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request);
    return {
      organizations: await listOrganizations(principal.subject),
      activeOrganizationId: principal.tenantId,
    };
  });
}
export function POST(request: Request) {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    const input = await parseJsonObject(request);
    return createOrganizationUsing(
      getSystemDb(),
      {
        name: typeof input.name === "string" ? input.name : "",
        slug: typeof input.slug === "string" ? input.slug : "",
      },
      principal.subject,
    );
  });
}
