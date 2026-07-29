"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export type RailItem = {
  href: string;
  label: string;
  /** One monospace character. The console has no icon dependency and needs none. */
  glyph: string;
  tally?: number;
  /** Draw the tally in the accent colour: something needs attention. */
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
 * its width down to a 52px glyph strip on narrow viewports rather than
 * collapsing into a hamburger — an operator should always be able to see where
 * they are.
 */
export function Rail({ groups, children }: { groups: readonly RailGroup[]; children: React.ReactNode }) {
  const pathname = usePathname();
  return (
    <nav className="rail-nav" aria-label="Control plane">
      {groups.map((group) => (
        <div className="rail-group" key={group.label}>
          <p className="rail-group-label">{group.label}</p>
          {group.items.map((item) => {
            const current = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`rail-link${current ? " current" : ""}`}
                aria-current={current ? "page" : undefined}
                aria-disabled={item.disabled || undefined}
                tabIndex={item.disabled ? -1 : undefined}
              >
                <span className="glyph" aria-hidden="true">
                  {item.glyph}
                </span>
                <span className="text">{item.label}</span>
                {item.tally === undefined ? null : (
                  <span className={`tally${item.alert ? " alert" : ""}`}>{item.tally}</span>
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
