import { authorizeControlRequest } from "@/lib/auth/request";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";
import { validateZenExpressions } from "@/lib/zen/adapter";

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    const valueExpression = typeof body.valueExpression === "string" ? body.valueExpression : "";
    const filterExpression = typeof body.filterExpression === "string" ? body.filterExpression : "";
    return { diagnostics: validateZenExpressions(valueExpression, filterExpression) };
  });
}
