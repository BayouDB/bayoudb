import { tenantPage } from "@/lib/auth/tenant";
import { readStorageView } from "@/lib/storage/store";
import { SettingsView } from "@/components/console/settings-view";
import { listConnectedClientsUsing } from "@/lib/auth/connected-clients";
import { getSession } from "@/lib/auth/session";
import { getSystemDb } from "@/lib/db/client";
export default async function SettingsPage() {
  return tenantPage(async () => {
    const session = await getSession();
    const database = getSystemDb();
    const connectedClients = session
      ? await listConnectedClientsUsing(database, session.subject)
      : [];

    return (
      <SettingsView initialConnectedClients={connectedClients} storage={session?.subject === "deployment-admin" ? { connection: await readStorageView(database) } : undefined} />
    );
  });
}
