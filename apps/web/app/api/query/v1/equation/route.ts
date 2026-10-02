import { tenantQueryRoute } from "@/lib/auth/tenant";
import { authorizeQueryRequest } from "@/lib/auth/query";
import { parseChartEquationRequest, type ChartEquationRequest, type ChartEquationResponse } from "@/lib/query/equation-contract";
import { executeChartEquation } from "@/lib/query/equation-service";
import { queryPostUsing, type QueryRouteDependencies } from "@/lib/query/http";

export function POSTUsing(request: Request, dependencies: QueryRouteDependencies<ChartEquationRequest, ChartEquationResponse>): Promise<Response> {
  return queryPostUsing(request, parseChartEquationRequest, dependencies);
}

export function POST(request: Request): Promise<Response> {
  return tenantQueryRoute(request, () => POSTUsing(request, { authorize: authorizeQueryRequest, execute: executeChartEquation }));
}
