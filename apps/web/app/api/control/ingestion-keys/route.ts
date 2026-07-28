import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { listIngestionApiKeysUsing } from "@/lib/db/control-queries";
import { addIngestionApiKeyUsing } from "@/lib/db/ingestion-api-keys";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredString } from "@/lib/validation/request";

export async function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "ingestion_keys:read");
    return { ingestionKeys: await listIngestionApiKeysUsing(getDb()) };
  });
}

export async function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "ingestion_keys:write", true);
    const body = await parseJsonObject(request);
    return addIngestionApiKeyUsing(getDb(), requiredString(body.name, "name"));
  });
}
