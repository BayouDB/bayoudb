import { requireAdministrator } from "@/lib/auth/authorization";
import { authenticateControlRequest } from "@/lib/auth/request";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject } from "@/lib/validation/request";
import { readStorageView, saveStorageConnection } from "@/lib/storage/store";
export function GET(request: Request): Promise<Response> {
  return controlHandler(async () => {
    requireAdministrator(await authenticateControlRequest(request));
    return { connection: await readStorageView() };
  });
}
export function POST(request: Request): Promise<Response> {
  return controlHandler(async () => {
    requireAdministrator(await authenticateControlRequest(request, true));
    return saveStorageConnection(await parseJsonObject(request));
  });
}
