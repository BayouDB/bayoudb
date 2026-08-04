import { redirect } from "next/navigation";

import { DerivedWizard } from "@/components/console/derived-wizard";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { getSession } from "@/lib/auth/session";

import { firstParameter, metricNamespaces, resolveNamespace } from "../../data";

export default async function NewDerivedMetricPage({
  searchParams,
}: {
  searchParams: Promise<{ namespace?: string | string[]; returnTo?: string | string[] }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");
  const required = ["definitions:read", "definitions:write"] as const;
  const missing = required.filter((capability) => !session.capabilities.includes(capability));
  if (missing.length) {
    return (
      <View>
        <ViewHeader title="New derived metric" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Derived authoring unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Derived authoring unavailable</EmptyTitle>
              <EmptyDescription>This session is missing {missing.join(", ")}.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      </View>
    );
  }

  const [query, namespaces] = await Promise.all([searchParams, metricNamespaces()]);
  const namespace = resolveNamespace(namespaces, query.namespace);
  return (
    <DerivedWizard
      namespaces={namespaces}
      initialNamespaceId={namespace?.id ?? ""}
      returnTo={firstParameter(query.returnTo) ?? null}
    />
  );
}
