import Image from "next/image";
import { redirect } from "next/navigation";


import { Rail, type RailGroup } from "@/components/console/rail";
import { SignOut } from "@/components/console/sign-out";
import { getSession } from "@/lib/auth/session";
import { getMetricCatalogNavigationSummaryUsing, listDescriptorsUsing } from "@/lib/db/control-queries";
import { countPendingSuggestionsUsing } from "@/lib/recommendations/persistence";

/**
 * The console shell.
 *
 * Everything authenticated renders inside this layout, so the rail is mounted
 * once and navigation between views never repaints it. The tallies are read
 * here rather than per-view because they are what tells an operator where to
 * look next — an unscheduled definition or a pending suggestion is visible from
 * any view, without opening it.
 */
export default async function ConsoleLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/login");

  const canReadSuggestions = session.capabilities.includes("suggestions:read");
  const [descriptors, catalog, pendingSuggestions] = await Promise.all([
    listDescriptorsUsing(),
    getMetricCatalogNavigationSummaryUsing(),
    canReadSuggestions ? countPendingSuggestionsUsing() : Promise.resolve(0),
  ]);

  const groups: RailGroup[] = [
    {
      label: "Observe",
      items: [
        { href: "/", label: "Overview", icon: "activity" },
        {
          href: "/query",
          label: "Query",
          icon: "table",
          disabled: !session.capabilities.includes("queries:read"),
        },
        {
          href: "/catalog",
          label: "Event catalog",
          icon: "listTree",
          disabled: !session.capabilities.includes("descriptor_samples:read"),
        },
      ],
    },
    {
      label: "Shape",
      items: [
        { href: "/descriptors", label: "Descriptors", icon: "boxes", tally: descriptors.length },
        {
          href: "/metrics",
          label: "Metrics",
          icon: "sigma",
          // One entry for one browser: base and derived metrics are two tabs of
          // the same namespace-scoped catalog, so the tally counts both.
          tally: catalog.metricCount + catalog.derivedMetricCount,
          alert: catalog.unscheduledMetrics.length > 0,
        },
        { href: "/namespaces", label: "Namespaces", icon: "folderTree" },
        {
          href: "/suggestions",
          label: "Suggestions",
          icon: "sparkles",
          tally: canReadSuggestions ? pendingSuggestions : undefined,
          alert: pendingSuggestions > 0,
          disabled: !canReadSuggestions,
        },
      ],
    },
    {
      label: "Operate",
      items: [
        { href: "/keys", label: "Ingestion keys", icon: "key" },
        { href: "/settings", label: "Retention & AI", icon: "settings" },
        { href: "/mcp", label: "MCP", icon: "plug" },
      ],
    },
  ];

  return (
    <div className="grid h-dvh grid-cols-[232px_minmax(0,1fr)] overflow-hidden max-[900px]:grid-cols-[52px_minmax(0,1fr)]">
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
        <Rail groups={groups}>{null}</Rail>
        <div className="mt-auto flex items-center gap-2 border-t pt-2">
          <span className="grid min-w-0 leading-tight max-[900px]:hidden">
            <strong className="truncate text-xs">{session.subject}</strong>
            <span className="text-muted-foreground text-[10px]">administrator</span>
          </span>
          <SignOut />
        </div>
      </aside>
      {children}
    </div>
  );
}
