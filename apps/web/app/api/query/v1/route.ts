import { tenantQueryRoute } from "@/lib/auth/tenant";
import { authorizeQueryRequest } from "@/lib/auth/query";
import { parseQueryRequest, type QueryRequest } from "@/lib/query/contract";
import type { QueryResponse } from "@/lib/query/types";
import { queryPostUsing, type QueryRouteDependencies as Dependencies } from "@/lib/query/http";
import { executeQuery } from "@/lib/query/service";

export type QueryRouteDependencies = Dependencies<QueryRequest, QueryResponse>;
export function POSTUsing(request: Request, dependencies: QueryRouteDependencies): Promise<Response> {
  return queryPostUsing(request, parseQueryRequest, dependencies);
}

export function POST(request: Request): Promise<Response> {
  return tenantQueryRoute(request, async () => {
    return POSTUsing(request, { authorize: authorizeQueryRequest, execute: executeQuery });
  });
}
