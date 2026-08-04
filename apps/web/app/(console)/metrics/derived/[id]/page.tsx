import { notFound, redirect } from "next/navigation";

import { DerivedWizard } from "@/components/console/derived-wizard";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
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
  const session = await getSession();
  if (!session) redirect("/login");
  const required = ["definitions:read", "definitions:write"] as const;
  const missing = required.filter((capability) => !session.capabilities.includes(capability));
  if (missing.length) {
    return (
      <View>
        <ViewHeader title="Edit derived metric" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Derived editing unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Derived editing unavailable</EmptyTitle>
              <EmptyDescription>This session is missing {missing.join(", ")}.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      </View>
    );
  }

  const [{ id }, query, namespaces] = await Promise.all([params, searchParams, metricNamespaces()]);
  const view = await getDerivedMetricUsing(getDb(), id).catch((cause: unknown) => {
    if (cause instanceof ApplicationError && cause.code === "not_found") return null;
    throw cause;
  });
  if (!view) notFound();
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
}
