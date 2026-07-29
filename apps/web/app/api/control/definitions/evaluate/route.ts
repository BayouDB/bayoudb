import { authorizeControlRequest } from "@/lib/auth/request";
import { validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";
import { evaluateZenReadout } from "@/lib/zen/evaluate";

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    const expression = typeof body.expression === "string" ? body.expression : "";
    if (typeof body.eventJson !== "string") throw validationError({ eventJson: ["must be JSON text"] });
    const section = body.section === "filter" ? "filter" : "value";
    return evaluateZenReadout(expression, body.eventJson, section);
  });
}
