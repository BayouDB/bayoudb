import { redirect } from "next/navigation";

import { ControlPlane } from "@/components/control-plane/control-plane";
import type { Definition, Descriptor, IngestionKey } from "@/components/control-plane/types";
import { getSession } from "@/lib/auth/session";
import { listDefinitionsUsing, listDescriptorsUsing, listIngestionApiKeysUsing } from "@/lib/db/control-queries";

export default async function Home() {
  const session = await getSession();
  if (!session) redirect("/login");
  const ingestUrl = process.env.BAYOU_PUBLIC_INGEST_URL || "http://127.0.0.1:8080/ingest";
  const [descriptors, definitions, keys] = await Promise.all([
    listDescriptorsUsing(), listDefinitionsUsing(), listIngestionApiKeysUsing(),
  ]);
  const serializedKeys = keys.map((key) => ({
    ...key,
    createdAt: key.createdAt.toISOString(),
    revokedAt: key.revokedAt?.toISOString() ?? null,
  }));
  return <ControlPlane
    initialDescriptors={descriptors as Descriptor[]}
    initialDefinitions={definitions as Definition[]}
    initialKeys={serializedKeys as IngestionKey[]}
    ingestUrl={ingestUrl}
    capabilities={session.capabilities}
  />;
}
