import { QueryKeys } from "@/components/console/query-keys";
import { tenantPage } from "@/lib/auth/tenant";
import { IngestionKeysView } from "@/components/console/ingestion-keys-view";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { listIngestionApiKeysUsing } from "@/lib/db/control-queries";

export default async function IngestionKeysPage() {
  return tenantPage(async () => {
    const session = await getSession();
    const canRead = session ? hasPermission(session, "ingestion_keys:read") : false;
    const canWrite = session ? hasPermission(session, "ingestion_keys:write") : false;
    const keys = canRead
      ? (await listIngestionApiKeysUsing()).map((key) => ({
          ...key,
          createdAt: key.createdAt.toISOString(),
          revokedAt: key.revokedAt?.toISOString() ?? null,
        }))
      : [];
    const ingestUrl = process.env.BAYOU_PUBLIC_INGEST_URL || "http://127.0.0.1:8080/ingest";

    return (
      <IngestionKeysView
        initialKeys={keys}
        ingestUrl={ingestUrl}
        canRead={canRead}
        canWrite={canWrite}
      >
      {session?.roles.some(role => role.systemKey === "administrator") && <QueryKeys />}
      </IngestionKeysView>
    );
  });
}
