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
import { hasPermission, requireNamespacePermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { getDerivedMetricUsing } from "@/lib/db/derived";
import { ApplicationError } from "@/lib/errors/application-error";

import { firstParameter, metricNamespaces } from "../../data";

export default async function EditDerivedMetricPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    const required = ["definitions:read", "definitions:write"] as const;
    const missing = required.filter((permission) => !hasPermission(session, permission));
    if (missing.length) {
      return (
        <View>
          <ViewHeader title="Edit equation" />
          <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
          <Surface center label="Equation editing unavailable">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>Equation editing unavailable</EmptyTitle>
                <EmptyDescription>This session is missing {missing.join(", ")}.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </Surface>
        </View>
      );
    }

    const [{ id }, query] = await Promise.all([params, searchParams]);
    const view = await getDerivedMetricUsing(getDb(), id).catch((cause: unknown) => {
      if (cause instanceof ApplicationError && cause.code === "not_found") return null;
      throw cause;
    });
    if (!view) notFound();
    requireNamespacePermission(session, "definitions:read", view.namespaceId, "Derived metric");
    requireNamespacePermission(session, "definitions:write", view.namespaceId, "Derived metric");
    const namespaces = await metricNamespaces(session, "definitions:write");
    return (
      <DerivedWizard
        namespaces={namespaces}
        // Always the persisted namespace: a published derived metric cannot move,
        // so the URL has no say in which scope it belongs to.
        initialNamespaceId={view.namespaceId}
        returnTo={firstParameter(query.returnTo) ?? null}
        definition={{
          ...view,
          deletedAt: view.deletedAt?.toISOString() ?? null,
          createdAt: view.createdAt.toISOString(),
          updatedAt: view.updatedAt.toISOString(),
        }}
      />
    );
  });
}
