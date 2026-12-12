import { OrganizationSwitcher } from "@/components/console/organization-switcher";
import { listOrganizations } from "@/lib/auth/organizations";
import { tenantPage } from "@/lib/auth/tenant";
import { readStorageView } from "@/lib/storage/store";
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
        label: "Workspace",
        items: [
          { href: "/", label: "Overview", icon: "activity" },
          { href: "/catalog", label: "Event catalog", icon: "listTree", disabled: !canReadCatalog },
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
        label: "Connections",
        items: [
          { href: "/keys", label: "Ingestion keys", icon: "key", disabled: !hasPermission(session, "ingestion_keys:read") },
          { href: "/mcp", label: "MCP", icon: "plug" },
        ],
      },
      {
        label: "Manage",
        items: [
          { href: "/settings", label: "Settings", icon: "settings" },
          ...(isAdministrator ? [
          { href: "/users", label: "Members", icon: "users" as const },
          { href: "/roles", label: "Roles", icon: "shield" as const },
          ] : []),
          ...(session.subject === DEPLOYMENT_ADMIN_USER_ID ? [{ href: "/admin/users", label: "Platform admin", icon: "shield" as const }] : []),
        ],
      },
    ];

    const shortcuts: RailGroup["items"] = [];
    if (canReadDescriptors && hasPermission(session, "descriptors:write")) shortcuts.push({ href: "/descriptors/new", label: "New descriptor", icon: "boxes" });
    if (hasPermission(session, "definitions:write")) {
      if (canReadDescriptors) shortcuts.push({ href: "/metrics/new", label: "New metric", icon: "sigma" });
      if (canReadDefinitions) shortcuts.push({ href: "/metrics/derived/new", label: "New equation", icon: "sigma" });
    }

    return (
      <div className="fixed inset-0 grid grid-cols-[242px_minmax(0,1fr)] overflow-hidden max-[900px]:grid-cols-1 max-[900px]:grid-rows-[auto_minmax(0,1fr)]">
        <Rail groups={groups} shortcuts={shortcuts} organization={
          <>
            <OrganizationSwitcher organizations={await listOrganizations(session.subject)} activeId={session.tenantId} />
            {!storageConfigured && <div className="rounded-md border border-status-warn-border bg-status-warn-bg p-3 text-xs text-status-warn" role="status">
              {session.subject === DEPLOYMENT_ADMIN_USER_ID ? <Link href="/settings">Connect ClickHouse to start collecting metrics →</Link> : "Storage is not ready. Contact your platform administrator."}
            </div>}
          </>
        }>
          <div className="flex items-center gap-2 border-t px-1 pt-4">
            <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-secondary text-sm font-semibold uppercase">{session.name.slice(0, 1)}</span>
            <div className="grid min-w-0 flex-1 gap-0.5">
              <strong className="truncate text-xs" title={session.email}>{session.name}</strong>
              <span className="truncate text-[11px] text-muted-foreground">{session.roles.map(role => role.name).join(", ")}</span>
            </div>
            <SignOut />
          </div>
        </Rail>
        {children}
      </div>
    );
  });
}
