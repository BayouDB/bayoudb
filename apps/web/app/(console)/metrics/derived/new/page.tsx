import { tenantPage } from "@/lib/auth/tenant";
import { notFound, redirect } from "next/navigation";

import { DerivedWizard } from "@/components/console/derived-wizard";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { firstParameter, metricNamespaces, resolveNamespace } from "../../data";

export default async function NewDerivedMetricPage({
  searchParams,
}: {
  searchParams: Promise<{ source?: string | string[]; namespace?: string | string[]; returnTo?: string | string[] }>;
}) {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    const required = ["definitions:read", "definitions:write"] as const;
    const missing = required.filter((permission) => !hasPermission(session, permission));
    if (missing.length) {
      return (
        <View>
          <ViewHeader title="New equation" />
          <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
          <Surface center label="Equation authoring unavailable">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>Equation authoring unavailable</EmptyTitle>
                <EmptyDescription>This session is missing {missing.join(", ")}.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </Surface>
        </View>
      );
    }

    const [query, namespaces] = await Promise.all([searchParams, metricNamespaces(session, "definitions:write")]);
    const namespace = resolveNamespace(namespaces, query.namespace);
    if (query.namespace !== undefined && !namespace) notFound();
    return (
      <DerivedWizard
        namespaces={namespaces}
        initialSourceId={firstParameter(query.source)}
        initialNamespaceId={namespace?.id ?? ""}
        returnTo={firstParameter(query.returnTo) ?? null}
      />
    );
  });
}
