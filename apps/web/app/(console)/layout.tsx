import { redirect } from "next/navigation";

import { Rail, type RailGroup } from "@/components/console/rail";
import { SignOut } from "@/components/console/sign-out";
import { getSession } from "@/lib/auth/session";
import { listDefinitionsUsing, listDescriptorsUsing } from "@/lib/db/control-queries";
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
  const [descriptors, definitions, pendingSuggestions] = await Promise.all([
    listDescriptorsUsing(),
    listDefinitionsUsing(),
    canReadSuggestions ? countPendingSuggestionsUsing() : Promise.resolve(0),
  ]);

  const unscheduled = definitions.filter(({ schedulingStatus }) => schedulingStatus === "unscheduled").length;

  const groups: RailGroup[] = [
    {
      label: "Observe",
      items: [
        { href: "/", label: "Overview", glyph: "◉" },
        {
          href: "/query",
          label: "Query",
          glyph: "▤",
          disabled: !session.capabilities.includes("queries:read"),
        },
        {
          href: "/catalog",
          label: "Event catalog",
          glyph: "≡",
          disabled: !session.capabilities.includes("descriptor_samples:read"),
        },
      ],
    },
    {
      label: "Shape",
      items: [
        { href: "/descriptors", label: "Descriptors", glyph: "◈", tally: descriptors.length },
        {
          href: "/metrics",
          label: "Metrics",
          glyph: "∑",
          tally: definitions.length,
          alert: unscheduled > 0,
        },
        {
          href: "/suggestions",
          label: "Suggestions",
          glyph: "✦",
          tally: canReadSuggestions ? pendingSuggestions : undefined,
          alert: pendingSuggestions > 0,
          disabled: !canReadSuggestions,
        },
      ],
    },
    {
      label: "Operate",
      items: [
        { href: "/keys", label: "Ingestion keys", glyph: "⚿" },
        { href: "/settings", label: "Retention & AI", glyph: "⚙" },
      ],
    },
  ];

  return (
    <div className="console">
      <aside className="rail">
        <div className="rail-brand">
          <span className="glyph" aria-hidden="true">
            B
          </span>
          <strong>BayouDB</strong>
          <span className="version">v1</span>
        </div>
        <Rail groups={groups}>{null}</Rail>
        <div className="rail-foot">
          <span className="who">
            <strong>{session.subject}</strong>
            <span>administrator</span>
          </span>
          <SignOut />
        </div>
      </aside>
      {children}
    </div>
  );
}
