import { readStorageView } from "@/lib/storage/store";
import { SettingsView } from "@/components/console/settings-view";
import { listConnectedClientsUsing } from "@/lib/auth/connected-clients";
import { getSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
export default async function SettingsPage() {
  const session = await getSession();
  const database = getDb();
  const connectedClients = session
    ? await listConnectedClientsUsing(database, session.subject)
    : [];

  return (
    <SettingsView initialConnectedClients={connectedClients} storage={session?.roles.some((role) => role.systemKey === "administrator") ? { connection: await readStorageView(database) } : undefined} />
  );
}
