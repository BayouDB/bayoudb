import { authorizeControlRequest } from "@/lib/auth/request";
import { previewBaseMetric } from "@/lib/definitions/preview";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    return previewBaseMetric({
      draft: body.draft,
      eventJson: body.eventJson,
    });
  });
}

