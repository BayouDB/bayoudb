import { redirect } from "next/navigation";

import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import { QueryConsole } from "@/components/console/query-console";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { readGrafanaBridgeConfig } from "@/lib/integrations/grafana-config";

export default async function QueryPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!hasPermission(session, "queries:read")) {
    return (
      <View>
        <ViewHeader title="Query" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Query unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Query unavailable</EmptyTitle>
              <EmptyDescription>This session is missing queries:read.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      </View>
    );
  }
  return <QueryConsole grafanaConfig={readGrafanaBridgeConfig()} />;
}
