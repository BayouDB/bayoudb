import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { evaluateBaseMetricExpression } from "@/lib/definitions/preview";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requirePermission(principal, "definitions:write");
      const body = await parseJsonObject(request);
      return evaluateBaseMetricExpression({
        expression: body.expression,
        eventJson: body.eventJson,
        section: body.section,
        rowSource: body.rowSource,
      });
    });
  });
}
