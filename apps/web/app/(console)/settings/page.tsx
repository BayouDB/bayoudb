import { asc, eq, isNull } from "drizzle-orm";

import { SettingsView } from "@/components/console/settings-view";
import { listConnectedClientsUsing } from "@/lib/auth/connected-clients";
import { getSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { descriptors, unmatchedSamplingConfig } from "@/lib/db/schema";

export default async function SettingsPage() {
  const session = await getSession();
  const canReadUnmatched = session?.capabilities.includes("unmatched_samples:read") ?? false;
  const canWriteSampling = session?.capabilities.includes("sampling:write") ?? false;
  const canManageAi = session?.capabilities.includes("ai_settings:write") ?? false;
  const database = getDb();

  const [descriptorRows, unmatchedRows, connectedClients] = await Promise.all([
    database
      .select({
        id: descriptors.id,
        name: descriptors.name,
        samplingEnabled: descriptors.samplingEnabled,
        samplingTtlHours: descriptors.samplingTtlHours,
        revision: descriptors.revision,
      })
      .from(descriptors)
      .where(isNull(descriptors.deletedAt))
      .orderBy(asc(descriptors.name), asc(descriptors.id)),
    canReadUnmatched
      ? database
          .select({
            enabled: unmatchedSamplingConfig.enabled,
            ttlHours: unmatchedSamplingConfig.ttlHours,
            sampleScopeId: unmatchedSamplingConfig.sampleScopeId,
            revision: unmatchedSamplingConfig.revision,
          })
          .from(unmatchedSamplingConfig)
          .where(eq(unmatchedSamplingConfig.singleton, true))
          .limit(1)
      : Promise.resolve([]),
    session
      ? listConnectedClientsUsing(database, session.subject)
      : Promise.resolve([]),
  ]);

  return (
    <SettingsView
      initialDescriptors={descriptorRows}
      initialUnmatched={unmatchedRows[0] ?? null}
      canReadUnmatched={canReadUnmatched}
      canWriteSampling={canWriteSampling}
      canManageAi={canManageAi}
      initialConnectedClients={connectedClients}
    />
  );
}
