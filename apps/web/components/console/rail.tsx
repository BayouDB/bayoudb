"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  FolderTree,
  Boxes,
  Calculator,
  KeyRound,
  ListTree,
  Plug,
  Settings,
  Sigma,
  Sparkles,
  Table2,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

// An icon name resolved client-side. The layout is a server component and the
// rail is a client component, so a LucideIcon function (it is one) cannot cross
// that boundary; the layout passes a string and the rail maps it.
const RAIL_ICONS = {
  activity: Activity,
  boxes: Boxes,
  calculator: Calculator,
  key: KeyRound,
  folderTree: FolderTree,
  listTree: ListTree,
  plug: Plug,
  settings: Settings,
  sigma: Sigma,
  sparkles: Sparkles,
  table: Table2,
} as const satisfies Record<string, LucideIcon>;

export type RailIcon = keyof typeof RAIL_ICONS;

export type RailItem = {
  href: string;
  label: string;
  icon: RailIcon;
  tally?: number;
  /** Draw the tally in the warning colour: something needs attention. */
  alert?: boolean;
  /** Missing capability. Shown, disabled, so the console does not lie about its shape. */
  disabled?: boolean;
};

export type RailGroup = { label: string; items: RailItem[] };

/**
 * Permanent left navigation.
 *
 * Routed, not anchored: each item is a real page that fits its own viewport,
 * which is what replaced the single scrolling column of panels. The rail keeps
 * its width down to a 52px icon strip on narrow viewports rather than
 * collapsing into a hamburger — an operator should always be able to see where
 * they are. That rules out shadcn's `sidebar`, which ships a mobile `Sheet`.
 */
export function Rail({
  groups,
  children,
}: {
  groups: readonly RailGroup[];
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  return (
    <nav className="flex min-h-0 flex-col gap-3" aria-label="Control plane">
      {groups.map((group) => (
        <div className="grid gap-0.5" key={group.label}>
          <p className="text-muted-foreground px-2 pb-0.5 text-[10px] font-medium tracking-widest uppercase max-[900px]:hidden">
            {group.label}
          </p>
          {group.items.map((item) => {
            const current =
              item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
            const Icon = RAIL_ICONS[item.icon];
            return (
              <Link
                key={item.href}
                href={item.href}
                className={cn(
                  "relative flex h-8 items-center gap-2 rounded-md px-2 text-xs before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full",
                  current
                    ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium before:bg-primary"
                    : "text-muted-foreground hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground before:bg-transparent",
                  item.disabled && "pointer-events-none opacity-40",
                )}
                aria-current={current ? "page" : undefined}
                aria-disabled={item.disabled || undefined}
                tabIndex={item.disabled ? -1 : undefined}
              >
                <Icon className="size-4 shrink-0" aria-hidden="true" />
                <span className="truncate max-[900px]:hidden">{item.label}</span>
                {item.tally === undefined ? null : (
                  <Badge
                    variant={item.alert ? "warn" : "off"}
                    className="ml-auto max-[900px]:hidden"
                  >
                    {item.tally}
                  </Badge>
                )}
              </Link>
            );
          })}
        </div>
      ))}
      {children}
    </nav>
  );
}
