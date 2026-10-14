import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requirePermission } from "@/lib/auth/authorization";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";
import { validateZenExpressions } from "@/lib/zen/adapter";

export async function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return controlHandler(async () => {
      const principal = await authenticateControlRequest(request, true);
      requirePermission(principal, "definitions:write");
      const body = await parseJsonObject(request);
      const valueExpression = typeof body.valueExpression === "string" ? body.valueExpression : "";
      const filterExpression = typeof body.filterExpression === "string" ? body.filterExpression : "";
      const rowSourceExpression = typeof body.rowSourceExpression === "string" ? body.rowSourceExpression : null;
      return { diagnostics: validateZenExpressions(valueExpression, filterExpression, rowSourceExpression) };
    });
  });
}
