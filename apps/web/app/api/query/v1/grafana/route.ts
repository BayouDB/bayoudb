import { executeAnalysis } from "@/lib/query/analysis-service";
import { tenantQueryRoute } from "@/lib/auth/tenant";
import { authorizeQueryRequest } from "@/lib/auth/query";
import { executeGrafanaQuery, parseGrafanaQuery } from "@/lib/integrations/grafana-query";
import { queryPostUsing, type QueryRouteDependencies } from "@/lib/query/http";
import { executeQuery } from "@/lib/query/service";
import { executeChartEquation } from "@/lib/query/equation-service";

type Evaluation = ReturnType<typeof parseGrafanaQuery>;
type Result = Awaited<ReturnType<typeof executeGrafanaQuery>>;
export function POSTUsing(request: Request, dependencies: QueryRouteDependencies<Evaluation, Result>): Promise<Response> {
  return queryPostUsing(request, parseGrafanaQuery, dependencies);
}
export function POST(request: Request): Promise<Response> {
  return tenantQueryRoute(request, () => POSTUsing(request, {
    authorize: authorizeQueryRequest,
    execute: evaluation => executeGrafanaQuery(evaluation, { execute: executeQuery, executeEquation: executeChartEquation, executeAnalysis }),
  }));
}
