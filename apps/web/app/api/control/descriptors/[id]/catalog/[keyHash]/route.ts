import { and, eq, isNull } from "drizzle-orm";
import { authorizeControlRequest } from "@/lib/auth/request";
import { queryCatalogPayload, validateCatalogScopeId } from "@/lib/clickhouse/catalog";
import { getDb } from "@/lib/db/client";
import { descriptors } from "@/lib/db/schema";
import { notFound } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string; keyHash: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "descriptor_samples:read");
    const { id: rawId, keyHash } = await context.params;
    const id = validateCatalogScopeId(rawId, "id");
    const [descriptor] = await getDb().select({ id: descriptors.id }).from(descriptors)
      .where(and(eq(descriptors.id, id), isNull(descriptors.deletedAt))).limit(1);
    if (!descriptor) throw notFound("descriptor");
    return queryCatalogPayload("descriptor", id, keyHash);
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
