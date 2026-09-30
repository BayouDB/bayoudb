import { parseJsonObject, requiredUuid } from "@/lib/validation/request";
import { randomBytes, createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireAdministrator } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { queryApiKeys } from "@/lib/db/schema";
import { controlHandler } from "@/lib/errors/http";
import { validationError } from "@/lib/errors/application-error";
export function GET(request: Request) {
  return tenantRoute(request, () =>
    controlHandler(async () => {
      requireAdministrator(await authenticateControlRequest(request));
      return {
        keys: await getDb()
          .select({
            id: queryApiKeys.id,
            name: queryApiKeys.name,
            keyPrefix: queryApiKeys.keyPrefix,
            revokedAt: queryApiKeys.revokedAt,
          })
          .from(queryApiKeys),
      };
    }),
  );
}
export function POST(request: Request) {
  return tenantRoute(request, () =>
    controlHandler(async () => {
      requireAdministrator(await authenticateControlRequest(request, true));
      const { name } = await parseJsonObject(request);
      if (typeof name !== "string" || !name.trim() || name.length > 80)
        throw validationError({ name: ["Name (1–80 characters) is required"] });
      const key = `byq_${randomBytes(32).toString("base64url")}`;
      const [saved] = await getDb()
        .insert(queryApiKeys)
        .values({
          name: name.trim(),
          keyPrefix: key.slice(0, 12),
          sha256: createHash("sha256").update(key).digest("hex"),
        })
        .returning({ id: queryApiKeys.id });
      return { id: saved!.id, key };
    }),
  );
}
export function DELETE(request: Request) {
  return tenantRoute(request, () =>
    controlHandler(async () => {
      requireAdministrator(await authenticateControlRequest(request, true));
      const { id } = await parseJsonObject(request);
      const [saved] = await getDb()
        .update(queryApiKeys)
        .set({ revokedAt: new Date() })
        .where(eq(queryApiKeys.id, requiredUuid(id, "id")))
        .returning({ id: queryApiKeys.id });
      return { revoked: Boolean(saved) };
    }),
  );
}
