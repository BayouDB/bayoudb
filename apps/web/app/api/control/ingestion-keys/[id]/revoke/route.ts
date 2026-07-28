import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { revokeIngestionApiKeyUsing } from "@/lib/db/ingestion-api-keys";
import { controlHandler } from "@/lib/errors/http";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "ingestion_keys:write", true);
    const { id } = await context.params;
    return revokeIngestionApiKeyUsing(getDb(), id);
  });
}
