import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { getDefinitionUsing } from "@/lib/db/control-queries";
import { backfillStatus } from "@/lib/db/backfills";
import { controlHandler } from "@/lib/errors/http";
import { notFound } from "@/lib/errors/application-error";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return tenantRoute(request, () => controlHandler(async () => {
    const principal = await authenticateControlRequest(request);
    const { id } = await context.params;
    const db = getDb();
    const owner = await getDefinitionUsing(db, id);
    if (!owner) throw notFound("Metric definition");
    requireNamespacePermission(principal, "definitions:read", owner.namespaceId, "Metric definition");
    return { backfill: await backfillStatus(db, id) };
  }));
}
