"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  BookOpen, Braces, ChartNoAxesCombined, CornerDownLeft, FolderTree, KeyRound,
  LayoutDashboard, Menu, Plug, ScanLine, Search, Settings, Shield, Users,
} from "lucide-react";

import { Wordmark } from "@/components/bayou";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { EventGuide } from "./event-guide";

const icons = {
  activity: LayoutDashboard, boxes: ScanLine, key: KeyRound, folderTree: FolderTree,
  listTree: Braces, plug: Plug, settings: Settings, shield: Shield,
  sigma: ChartNoAxesCombined, users: Users,
};

export type RailItem = {
  href: string;
  label: string;
  icon: keyof typeof icons;
  tally?: number;
  alert?: boolean;
  disabled?: boolean;
};
export type RailGroup = { label: string; items: RailItem[] };

export function Rail({ groups, shortcuts, organization, children }: {
  groups: RailGroup[];
  shortcuts: RailItem[];
  organization: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [overlay, setOverlay] = useState<"menu" | "guide" | "jump" | null>(null);
  const close = () => setOverlay(null);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k" || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      setOverlay("jump");
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const available = groups.map(group => ({ ...group, items: group.items.filter(item => !item.disabled) }));
  const jump = (
    <Button variant="outline" className="justify-start gap-2 border-border bg-card font-normal text-muted-foreground max-[900px]:size-9 max-[900px]:justify-center max-[900px]:p-0" aria-label="Jump to a page" onClick={() => setOverlay("jump")}>
      <Search />
      <span className="max-[900px]:hidden">Jump to…</span>
      <kbd title="Ctrl + K or ⌘ + K" className="ml-auto rounded border border-input px-1.5 text-[11px] max-[900px]:hidden">Ctrl / ⌘ K</kbd>
    </Button>
  );
  const navigation = (
    <div className="flex min-h-full flex-col gap-5 px-3.5 py-4">
      <Link href="/" className="inline-flex self-start px-1 py-1" onClick={close}><Wordmark /></Link>
      <div className="grid gap-3">{organization}<div className="grid max-[900px]:hidden">{jump}</div></div>
      <nav aria-label="Control plane" className="grid gap-5">
        {available.map(group => group.items.length > 0 && (
          <div key={group.label} className="grid gap-0.5">
            <p className="mb-1 px-3 text-[11px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">{group.label}</p>
            {group.items.map(item => {
              const current = pathname === item.href || pathname.startsWith(item.href + "/");
              const Icon = icons[item.icon];
              return (
                <Link key={item.href} href={item.href} onClick={close} aria-current={current ? "page" : undefined}
                  className={cn("flex h-9 items-center gap-3 rounded-md px-3 text-sm font-medium transition-colors",
                    current ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-muted hover:text-foreground")}>
                  <Icon className="size-[17px] shrink-0" aria-hidden />
                  {item.label}
                  {item.tally !== undefined && <span className={cn("ml-auto rounded-sm px-1.5 font-mono text-[11px]", item.alert ? "bg-status-warn-bg text-status-warn" : "bg-background/60 text-muted-foreground")}>{item.tally}</span>}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
      <div className="mt-auto grid gap-3">
        <Button variant="ghost" className="justify-start gap-3 px-3" onClick={() => setOverlay("guide")}><BookOpen />How BayouDB works</Button>
        {children}
      </div>
    </div>
  );

  return (
    <>
      <aside className="min-h-0 overflow-auto border-r border-sidebar-border bg-sidebar text-sidebar-foreground max-[900px]:hidden">{overlay !== "menu" && navigation}</aside>
      <div className="flex items-center justify-between border-b bg-sidebar px-3 py-2 min-[901px]:hidden">
        <Button variant="ghost" size="icon" aria-label="Open navigation" onClick={() => setOverlay("menu")}><Menu /></Button>
        <Link href="/"><Wordmark /></Link>
        {jump}
      </div>
      <Dialog open={overlay === "menu"} onOpenChange={open => { if (!open) close(); }}>
        <DialogContent variant="drawer" className="right-auto left-0 block w-72 overflow-y-auto border-r bg-sidebar">
          <DialogTitle className="sr-only">Navigation</DialogTitle>
          {overlay === "menu" && navigation}
        </DialogContent>
      </Dialog>
      <Dialog open={overlay === "jump"} onOpenChange={open => { if (!open) close(); }}>
        {overlay === "jump" && <JumpMenu items={[...shortcuts, ...available.flatMap(g => g.items)]} close={close} />}
      </Dialog>
      <EventGuide open={overlay === "guide"} onOpenChange={open => { if (!open) close(); }} />
    </>
  );
}

function JumpMenu({ items, close }: { items: RailItem[]; close: () => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const links = useRef<HTMLAnchorElement[]>([]);
  const results = items.filter(item => item.label.toLowerCase().includes(query.toLowerCase().trim()));
  function move(to: number) {
    if (!results.length) return;
    const index = (to + results.length) % results.length;
    links.current[index]?.scrollIntoView({ block: "nearest" });
    setActive(index);
  }
  return (
    <DialogContent initialFocus={input} className="sm:max-w-lg">
      <DialogTitle>Jump to…</DialogTitle>
      <DialogDescription className="sr-only">Use arrow keys to choose a page and Enter to open it.</DialogDescription>
      <Input autoComplete="off" role="combobox" aria-controls="jump-results" aria-expanded aria-activedescendant={results.length ? `jump-${active}` : undefined}
        ref={input} aria-label="Find a page or action" placeholder="Find a page or action…" value={query}
        onChange={event => { setQuery(event.target.value); setActive(0); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            // The dialog restores focus to its trigger before the key's default click.
            event.preventDefault();
            links.current[active]?.click();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            move(active + (event.key === "ArrowDown" ? 1 : -1));
          }
        }} />
      <div id="jump-results" role="listbox" aria-label="Destinations" className="max-h-[50dvh] overflow-auto">
        {results.map(({ href, label, icon }, index) => {
          const Icon = icons[icon];
          return <Link key={href} href={href} role="option" aria-selected={index === active} id={`jump-${index}`} tabIndex={-1}
            ref={element => { if (element) links.current[index] = element; else delete links.current[index]; }}
            onMouseMove={() => setActive(index)} onClick={close} className="flex items-center gap-3 rounded-md p-2.5 aria-selected:bg-accent">
            <Icon className="size-4 text-muted-foreground" />{label}{index === active && <CornerDownLeft className="ml-auto size-4" />}
          </Link>;
        })}
      </div>
      {!results.length && <p role="status">No pages found. Try another name.</p>}
    </DialogContent>
  );
}
