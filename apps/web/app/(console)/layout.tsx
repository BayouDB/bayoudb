import { OrganizationSwitcher } from "@/components/console/organization-switcher";
import { listOrganizations } from "@/lib/auth/organizations";
import { tenantPage } from "@/lib/auth/tenant";
import { readStorageView } from "@/lib/storage/store";
import Image from "next/image";
import Link from "next/link";
import { redirect } from "next/navigation";

import { Rail, type RailGroup } from "@/components/console/rail";
import { SignOut } from "@/components/console/sign-out";
import { authorizedNamespaceIds, hasPermission } from "@/lib/auth/authorization";
import { DEPLOYMENT_ADMIN_USER_ID } from "@/lib/auth/better-auth";
import { getSession } from "@/lib/auth/session";
import { getMetricCatalogNavigationSummaryUsing, listDescriptorsUsing } from "@/lib/db/control-queries";

/**
 * The console shell.
 *
 * Everything authenticated renders inside this layout, so the rail is mounted
 * once and navigation between views never repaints it. The tallies are read
 * here rather than per-view because they are what tells an operator where to
 * look next — an unscheduled definition is visible from any view without
 * opening it.
 */
export default async function ConsoleLayout({ children }: { children: React.ReactNode }) {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    if (session.passwordChangeRequired) redirect("/password/change");

    const canReadDescriptors = hasPermission(session, "descriptors:read");
    const canReadDefinitions = hasPermission(session, "definitions:read");
    const canReadCatalog =
      hasPermission(session, "descriptor_samples:read") ||
      hasPermission(session, "unmatched_samples:read");
    const canReadQueries = hasPermission(session, "queries:read");
    const canManageNamespaces = hasPermission(session, "namespaces:manage");
    const definitionNamespaceScope = canReadDefinitions
      ? authorizedNamespaceIds(session, "definitions:read")
      : new Set<string>();
    const isAdministrator = session.roles.some((role) => role.systemKey === "administrator");
    const [descriptors, catalog] = await Promise.all([
      canReadDescriptors ? listDescriptorsUsing() : Promise.resolve([]),
      canReadDefinitions
        ? getMetricCatalogNavigationSummaryUsing(undefined, definitionNamespaceScope)
        : Promise.resolve({
            metricCount: 0,
            derivedMetricCount: 0,
            scheduledMetricCount: 0,
            disabledMetricCount: 0,
            unscheduledMetrics: [],
            latestEnabledMetric: null,
          }),
    ]);

    const storageConfigured = (await readStorageView()) !== null;
    const groups: RailGroup[] = [
      {
        label: "Observe",
        items: [
          { href: "/", label: "Overview", icon: "activity" },
          { href: "/query", label: "Query", icon: "table", disabled: !canReadQueries },
          { href: "/catalog", label: "Event catalog", icon: "listTree", disabled: !canReadCatalog },
        ],
      },
      {
        label: "Shape",
        items: [
          { href: "/descriptors", label: "Descriptors", icon: "boxes", tally: descriptors.length, disabled: !canReadDescriptors },
          {
            href: "/metrics",
            label: "Metrics",
            icon: "sigma",
            tally: canReadDefinitions ? catalog.metricCount + catalog.derivedMetricCount : undefined,
            alert: canReadDefinitions && catalog.unscheduledMetrics.length > 0,
            disabled: !canReadDefinitions,
          },
          { href: "/namespaces", label: "Namespaces", icon: "folderTree", disabled: !canReadDefinitions && !canManageNamespaces },
        ],
      },
      {
        label: "Operate",
        items: [
          { href: "/keys", label: "Ingestion keys", icon: "key", disabled: !hasPermission(session, "ingestion_keys:read") },
          { href: "/settings", label: "Settings", icon: "settings" },
          { href: "/mcp", label: "MCP", icon: "plug" },
        ],
      },
      ...(isAdministrator ? [{
        label: "Organization",
        items: [
          { href: "/users", label: "Members", icon: "users" as const },
          { href: "/roles", label: "Roles", icon: "shield" as const },
        ],
      }] : []),
      ...(session.subject === DEPLOYMENT_ADMIN_USER_ID ? [{
        label: "Platform",
        items: [{ href: "/admin/users", label: "Platform admin", icon: "shield" as const }],
      }] : []),
    ];

    return (
      <div className="fixed inset-0 grid grid-cols-[232px_minmax(0,1fr)] overflow-hidden max-[900px]:grid-cols-[52px_minmax(0,1fr)]">
        <aside className="flex min-h-0 flex-col gap-2 overflow-y-auto border-r border-sidebar-border bg-sidebar p-2 text-sidebar-foreground">
          <div className="flex h-9 items-center gap-2 px-2">
            <Image
              src="/brand/bayoudb-gator.png"
              alt=""
              width={32}
              height={32}
              className="size-7 shrink-0 object-contain [image-rendering:pixelated]"
              priority
            />
            <strong className="text-sm max-[900px]:hidden">BayouDB</strong>
            <span className="text-muted-foreground font-mono text-[10px] max-[900px]:hidden">
              v1
            </span>
          </div>
          {!storageConfigured && <div className="rounded border p-2 text-xs" role="status">{session.subject === DEPLOYMENT_ADMIN_USER_ID ? <Link href="/settings">Connect ClickHouse to start collecting metrics →</Link> : "Storage is not ready. Contact your platform administrator."}</div>}
          <OrganizationSwitcher organizations={await listOrganizations(session.subject)} activeId={session.tenantId} />
          <Rail groups={groups}>{null}</Rail>
          <div className="mt-auto grid gap-2 border-t pt-2">
            <div className="grid min-w-0 gap-0.5 px-2 leading-tight max-[900px]:hidden">
              <strong className="truncate text-xs">{session.name}</strong>
              <span className="truncate text-[10px] text-muted-foreground">{session.email}</span>
              <span className="truncate text-[10px] text-muted-foreground">{session.roles.map((role) => role.name).join(", ")}</span>
              {session.subject !== DEPLOYMENT_ADMIN_USER_ID ? (
                <Link className="mt-1 text-[10px] text-primary-text hover:underline" href="/password/change">Change password</Link>
              ) : null}
            </div>
            <div className="flex justify-end"><SignOut /></div>
          </div>
        </aside>
        {children}
      </div>
    );
  });
}
