import { authorizeControlRequest } from "@/lib/auth/request";
import { evaluateBaseMetricExpression } from "@/lib/definitions/preview";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    return evaluateBaseMetricExpression({
      expression: body.expression,
      eventJson: body.eventJson,
      section: body.section,
      rowSource: body.rowSource,
    });
  });
}
