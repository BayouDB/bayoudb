import { tenantQueryRoute } from "@/lib/auth/tenant";
import { authorizeQueryRequest } from "@/lib/auth/query";
import { parseAnalysisRequest, type AnalysisRequest, type AnalysisResponse } from "@/lib/query/analysis-contract";
import { executeAnalysis } from "@/lib/query/analysis-service";
import { queryPostUsing, type QueryRouteDependencies } from "@/lib/query/http";

export function POSTUsing(request: Request, dependencies: QueryRouteDependencies<AnalysisRequest, AnalysisResponse>): Promise<Response> {
  return queryPostUsing(request, parseAnalysisRequest, dependencies);
}
export function POST(request: Request): Promise<Response> {
  return tenantQueryRoute(request, () => POSTUsing(request, { authorize: authorizeQueryRequest, execute: executeAnalysis }));
}
