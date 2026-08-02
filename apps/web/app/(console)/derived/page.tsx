import { redirect } from "next/navigation";

import { DerivedList } from "@/components/console/derived-list";
import type { DerivedView } from "@/components/console/derived-wizard";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { getSession } from "@/lib/auth/session";
import { listDerivedMetrics } from "@/lib/db/derived";

export default async function DerivedPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!session.capabilities.includes("definitions:read")) {
    return (
      <View>
        <ViewHeader title="Derived metrics" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Derived metrics unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Derived metrics unavailable</EmptyTitle>
              <EmptyDescription>This session is missing definitions:read.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      </View>
    );
  }

  // The repository speaks in `Date`; the client shares one wire type with the
  // API it refetches from, so the timestamps are serialized here rather than
  // leaving two shapes for the same row.
  const definitions: DerivedView[] = (await listDerivedMetrics()).map((view) => ({
    ...view,
    deletedAt: view.deletedAt?.toISOString() ?? null,
    createdAt: view.createdAt.toISOString(),
    updatedAt: view.updatedAt.toISOString(),
  }));

  return (
    <DerivedList
      initialDefinitions={definitions}
      canWrite={session.capabilities.includes("definitions:write")}
    />
  );
}
