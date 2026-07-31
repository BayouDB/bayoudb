import { redirect } from "next/navigation";

import { MetricList } from "@/components/console/metric-list";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import { getSession } from "@/lib/auth/session";

import { metricDefinitions } from "./data";

export default async function MetricsPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");
  const canRead = session.capabilities.includes("definitions:read");
  if (!canRead) {
    return (
      <View>
        <ViewHeader title="Metrics" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Metrics unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Metrics unavailable</EmptyTitle>
              <EmptyDescription>This session is missing definitions:read.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      </View>
    );
  }

  const [definitions, query] = await Promise.all([metricDefinitions(), searchParams]);
  const notice = Array.isArray(query.notice) ? query.notice[0] : query.notice;
  return (
    <MetricList
      initialDefinitions={definitions}
      canWrite={session.capabilities.includes("definitions:write")}
      initialNotice={notice}
    />
  );
}
