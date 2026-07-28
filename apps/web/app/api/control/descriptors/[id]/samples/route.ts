import { and, eq, isNull } from "drizzle-orm";
import { authorizeControlRequest } from "@/lib/auth/request";
import { querySamples } from "@/lib/clickhouse/samples";
import { getDb } from "@/lib/db/client";
import { descriptors } from "@/lib/db/schema";
import { notFound, validationError } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const response = await controlHandler(async () => {
    await authorizeControlRequest(request, "descriptor_samples:read");
    const { id } = await context.params;
    const [descriptor] = await getDb().select({ id: descriptors.id }).from(descriptors)
      .where(and(eq(descriptors.id, id), isNull(descriptors.deletedAt))).limit(1);
    if (!descriptor) throw notFound("descriptor");
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (limit !== undefined && !Number.isInteger(limit)) throw validationError({ limit: ["must be a whole number"] });
    return querySamples("descriptor", id, limit, url.searchParams.get("cursor"));
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
