import { parseJsonObject } from "@/lib/validation/request";
import { authenticateControlRequest } from "@/lib/auth/request";
import { switchOrganization } from "@/lib/auth/organizations";
import { errorResponse } from "@/lib/errors/http";
export async function POST(request: Request) {
  try {
    const principal = await authenticateControlRequest(request, true);
    const { organizationId } = await parseJsonObject(request);
    const cookie = await switchOrganization(
      principal,
      typeof organizationId === "string" ? organizationId : "",
    );
    return Response.json(
      { organizationId },
      {
        headers: { "Set-Cookie": cookie, "Cache-Control": "private, no-store" },
      },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
