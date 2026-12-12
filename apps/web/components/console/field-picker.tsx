import { useMemo, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type FieldOption = { path: string; kind: string; preview: string };

const PAGE_SIZE = 24;
export const fieldLimitNotice = "Field discovery covers up to 50,000 paths and 8 levels. Check the payload for other fields.";

// Filter the whole index before slicing. Only a page of controls enters the DOM,
// even after hundreds of page changes. Selections live in the draft, not here.
export function useFieldPage<T extends FieldOption>(paths: readonly T[], label: string) {
  const [term, setTerm] = useState("");
  const [kind, setKind] = useState("all");
  const [offset, setOffset] = useState(0);
  const kinds = useMemo(() => ["all", ...new Set(paths.map(field => field.kind))], [paths]);
  const results = useMemo(() => {
    const query = term.trim().toLowerCase();
    if (!query && kind === "all") return paths;
    const byPath: T[] = [], byValue: T[] = [];
    for (const field of paths) {
      if (kind !== "all" && field.kind !== kind) continue;
      const path = field.path.toLowerCase();
      if (query && path === query) byPath.unshift(field);
      else if (path.includes(query)) byPath.push(field);
      else if (field.preview.toLowerCase().includes(query)) byValue.push(field);
    }
    return byPath.concat(byValue);
  }, [paths, kind, term]);
  const start = offset >= results.length ? 0 : offset;
  const end = Math.min(start + PAGE_SIZE, results.length);
  return {
    visible: results.slice(start, end),
    key: JSON.stringify([term, kind, start]),
    controls: <div className="grid gap-2">
      <div className="flex min-w-0 gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" />
          <Input aria-label={label} className="pl-8 pr-7" placeholder="Find a path or value…" value={term}
            onChange={e => { setTerm(e.target.value); setOffset(0); }} />
          {term && <Button variant="ghost" size="icon-xs" aria-label="Clear field search" className="absolute right-1 top-1"
            onClick={() => { setTerm(""); setOffset(0); }}><X /></Button>}
        </div>
        {kinds.length > 2 && <Select value={kind} onValueChange={value => { setKind(value ?? "all"); setOffset(0); }}>
          <SelectTrigger aria-label="Field type" className="w-28"><SelectValue>{kind === "all" ? "All types" : kind}</SelectValue></SelectTrigger>
          <SelectContent>{kinds.map(k => <SelectItem key={k} value={k}>{k === "all" ? "All types" : k}</SelectItem>)}</SelectContent>
        </Select>}
      </div>
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <span className="mr-auto tabular-nums" role="status">{results.length > PAGE_SIZE ? `${start + 1}–${end} of ` : ""}{results.length.toLocaleString()} {results.length === 1 ? "field" : "fields"}</span>
        {results.length > PAGE_SIZE && <>
          <Button size="icon-xs" variant="outline" aria-label="Previous fields" disabled={!start} onClick={() => setOffset(start - PAGE_SIZE)}><ChevronLeft /></Button>
          <Button size="icon-xs" variant="outline" aria-label="Next fields" disabled={end === results.length} onClick={() => setOffset(end)}><ChevronRight /></Button>
        </>}
      </div>
    </div>,
  };
}

export function SelectedFields({ selected, onRemove }: { selected: string[]; onRemove: (path: string) => void }) {
  return selected.length ? <div className="flex max-h-28 min-w-0 flex-wrap gap-1.5 overflow-auto" aria-label="Selected grouping fields">
    {selected.map(path => <Button key={path} variant="secondary" size="sm" className="max-w-full font-mono text-xs"
      aria-label={`Remove ${path}`} title={path} onClick={() => onRemove(path)}><span className="truncate">{path}</span><X /></Button>)}
  </div> : null;
}

type PickerProps = {
  paths: readonly FieldOption[];
  selected: string[];
  multiple?: boolean;
  insert?: boolean;
  maxSelected?: number;
  onChoose: (path: string) => void;
};

export function FieldPicker(props: PickerProps) {
  const [open, setOpen] = useState(false);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger render={<Button size={props.insert ? "xs" : "sm"} variant="outline" className="min-w-0 justify-start" />}>
      <Search /><span className="truncate">{props.insert ? "Insert field" : props.multiple ? "Add grouping fields" : props.selected[0] || "Choose a field"}</span>
    </DialogTrigger>
    <DialogContent className="grid-rows-[auto_auto_minmax(0,1fr)_auto] overflow-hidden sm:max-w-xl">
      {open && <PickerBody {...props} close={() => setOpen(false)} />}
    </DialogContent>
  </Dialog>;
}

function PickerBody({ paths, selected, multiple, insert, maxSelected, onChoose, close }: PickerProps & { close: () => void }) {
  const page = useFieldPage(paths, insert ? "Find a field to insert" : multiple ? "Find grouping fields" : "Find measurement field");
  return <>
    <div className="grid gap-2 pr-6">
      <DialogTitle>{insert ? "Insert a field" : multiple ? "Group by" : "Choose a measurement"}</DialogTitle>
      <DialogDescription>{insert ? "Choose a path to insert at the cursor in your Zen expression." : multiple ? "Each combination creates a series. Avoid IDs and timestamps." : "Choose a numeric or text field from this event."}</DialogDescription>
      {multiple && <SelectedFields selected={selected} onRemove={onChoose} />}
    </div>
    {page.controls}
    <div key={page.key} className="grid max-h-[45dvh] min-h-0 gap-1 overflow-auto overscroll-contain">
      {!page.visible.length && <p className="p-4 text-sm text-muted-foreground">No matching fields.</p>}
      {page.visible.map(({ path, kind, preview }) => {
        const chosen = selected.includes(path);
        return <Button key={path} variant={chosen ? "secondary" : "ghost"} aria-pressed={chosen} aria-label={path}
          disabled={!chosen && maxSelected !== undefined && selected.length >= maxSelected}
          className="h-auto min-w-0 justify-start py-2.5 text-left" onClick={() => { onChoose(path); if (!multiple) close(); }}>
          <span className="grid min-w-0 flex-1 gap-1">
            <code className="break-all whitespace-normal text-xs">{path}</code>
            <span className="truncate text-xs font-normal text-muted-foreground">{kind}{preview && ` · ${preview}`}</span>
          </span>
          {chosen && <Check />}
        </Button>;
      })}
    </div>
    {multiple && <div className="flex items-center justify-between text-sm">
      <span className="text-muted-foreground">{selected.length}{maxSelected ? ` of ${maxSelected}` : ""} selected</span>
      <Button size="sm" onClick={close}>Done</Button>
    </div>}
  </>;
}
