import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { authorizedNamespaceIds, hasPermission, requireNamespacePermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { getDefinitionByMetricIdUsing } from "@/lib/db/control-queries";
import { metricDefinitions, metricDefinitionVersions, namespaces } from "@/lib/db/schema";
import { queryOverview } from "@/lib/clickhouse/overview";
import { controlHandler } from "@/lib/errors/http";
import { ApplicationError, notFound } from "@/lib/errors/application-error";
import { requiredUuid } from "@/lib/validation/request";

export async function GET(request: Request) {
  return tenantRoute(request, async () => {
    const response = await controlHandler(async () => {
      const principal = await authenticateControlRequest(request);
      const params = new URL(request.url).searchParams;
      const requested = params.get("metricId");
      const window = params.get("window") ?? "hour";
      if (window !== "hour" && window !== "day") throw new ApplicationError("validation", "window must be hour or day");
      const database = getDb();
      const scope = authorizedNamespaceIds(principal, "definitions:read");
      const traffic = !requested && hasPermission(principal, "descriptors:read");
      let metrics;
      if (requested) {
        const metricId = requiredUuid(requested, "metricId");
        const definition = await getDefinitionByMetricIdUsing(database, metricId);
        if (!definition) throw notFound("Metric definition");
        requireNamespacePermission(principal, "definitions:read", definition.namespaceId, "Metric definition");
        metrics = [{ metricId, definitionId: definition.id, namespaceId: definition.namespaceId,
          namespaceName: definition.namespaceName, name: definition.name }];
      } else {
        metrics = scope !== "all" && !scope.size ? [] : await database.select({
          metricId: metricDefinitionVersions.id, definitionId: metricDefinitions.id,
          namespaceId: metricDefinitions.namespaceId, namespaceName: namespaces.name, name: metricDefinitions.name,
        }).from(metricDefinitions)
          .innerJoin(metricDefinitionVersions, and(eq(metricDefinitionVersions.definitionId, metricDefinitions.id), eq(metricDefinitionVersions.isCurrent, true)))
          .innerJoin(namespaces, eq(namespaces.id, metricDefinitions.namespaceId))
          .where(and(isNull(metricDefinitions.deletedAt), ...(scope === "all" ? [] : [inArray(metricDefinitions.namespaceId, [...scope])])))
          .orderBy(asc(namespaces.name), asc(metricDefinitions.name)).limit(1001);
      }
      if (metrics.length > 1000) throw new ApplicationError("validation", "Overview supports up to 1,000 current metrics; open an individual metric for statistics");
      const { summaries, ...overview } = await queryOverview(metrics.map(m => m.metricId), traffic, window);
      return { ...overview, metrics: metrics.map(metric => ({ ...metric, ...summaries.get(metric.metricId)! })) };
    });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  });
}
