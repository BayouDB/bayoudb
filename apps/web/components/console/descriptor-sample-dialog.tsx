"use client";

import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowLeftIcon, ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { DiscoveredSample, SampleDiscoveryPage, SampleDiscoveryRequest } from "@/lib/catalog/discovery-contract";
import { parseDescriptorExamples } from "@/lib/ui/descriptor-examples";
import { api, catalogBase, decodePayload, type CatalogPayload } from "./api";

export function discoveryGroupLabel(value: string, groupBy: string): string {
  if (!value) return `${groupBy}: missing or non-scalar`;
  try {
    const parsed: unknown = JSON.parse(value);
    return !groupBy && Array.isArray(parsed) ? parsed.join(" · ") || "Empty object" : `${groupBy} = ${value}`;
  } catch { return value; }
}

export function DescriptorSampleDialog({
  initialTab, paths, canReadSamples, onClose, onAdd, subject = "descriptor", descriptorId,
}: {
  initialTab: "traffic" | "json";
  paths: string[];
  canReadSamples: boolean;
  onClose: () => void;
  onAdd: (json: string[], source: string, reference?: string) => boolean;
  subject?: "descriptor" | "metric";
  descriptorId?: string;
}) {
  const [tab, setTab] = useState(initialTab);
  const [pathText, setPathText] = useState(paths.join(", "));
  const [search, setSearch] = useState("");
  const [groupBy, setGroupBy] = useState(paths[0] ?? "");
  const [groupLabel, setGroupLabel] = useState<string>();
  const [groupValue, setGroupValue] = useState<string | undefined>();
  const [cursor, setCursor] = useState<string>();
  const [history, setHistory] = useState<Array<string | undefined>>([]);
  const [filters, setFilters] = useState({ paths, search: "", groupBy: paths[0] ?? "" });
  const [json, setJson] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loadingSample, setLoadingSample] = useState<string | null>(null);
  const [added, setAdded] = useState<string[]>([]);
  const payloadRequest = useRef<AbortController | null>(null);
  useEffect(() => () => payloadRequest.current?.abort(), []);

  const dirty = filters.search !== search || filters.groupBy !== groupBy
    || filters.paths.join(", ") !== pathText.split(",").map(p => p.trim()).filter(Boolean).join(", ");
  useEffect(() => {
    if (!dirty) return;
    const timer = setTimeout(() => {
      setFilters({ paths: pathText.split(",").map(p => p.trim()).filter(Boolean), search, groupBy });
      setGroupValue(undefined); setCursor(undefined); setHistory([]);
    }, 200);
    return () => clearTimeout(timer);
  }, [pathText, search, groupBy, dirty]);
  const request: SampleDiscoveryRequest = { ...filters, mode: groupValue === undefined ? "groups" : "examples", groupValue, cursor, descriptorId };
  const query = useQuery({
    queryKey: ["control", "sample-discovery", request],
    queryFn: ({ signal }) => api<SampleDiscoveryPage>("/api/control/sampling/discover", { method: "POST", body: JSON.stringify(request), signal }),
    enabled: tab === "traffic" && canReadSamples && !dirty,
    placeholderData: keepPreviousData,
    gcTime: 0,
    retry: false,
  });
  const busy = dirty || query.isFetching || query.isPlaceholderData;
  const page = query.data;

  async function addSample(sample: DiscoveredSample) {
    payloadRequest.current?.abort();
    const controller = new AbortController();
    payloadRequest.current = controller;
    const reference = `${sample.kind}:${sample.scopeId}:${sample.keyHash}`;
    setLoadingSample(reference); setError(null); setNotice(null);
    try {
      const base = catalogBase(sample.kind === "descriptor" ? { kind: "descriptor", descriptorId: sample.scopeId } : { kind: "unmatched" });
      const payload = await api<CatalogPayload | { oversized: unknown }>(`${base}/${sample.keyHash}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if ("oversized" in payload) throw new Error("This retained example is too large. Choose another example or paste a smaller object.");
      if (onAdd(parseDescriptorExamples(decodePayload(payload)), sample.sourceName, reference)) {
        setAdded(current => [...current, reference]); setNotice(`Example added. The ${subject === "metric" ? "event scope" : "descriptor"} is unchanged.`);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load this example.");
    } finally { if (!controller.signal.aborted) setLoadingSample(null); }
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent variant="drawer" className="sm:max-w-3xl">
      <DialogHeader className="border-b p-4 pr-12">
        <DialogTitle>{subject === "metric" ? "Try custom examples" : "Add test examples"}</DialogTitle>
        <DialogDescription>Examples test the {subject}. Browse filters never change its event scope.</DialogDescription>
      </DialogHeader>
      <div className="grid min-h-0 content-start gap-4 overflow-auto p-4">
        <ToggleGroup aria-label="Example source" value={[tab]} onValueChange={([next]) => { if (next) setTab(next as typeof tab); }} variant="outline" spacing={0}>
          <ToggleGroupItem value="traffic" disabled={!canReadSamples}>Browse traffic</ToggleGroupItem>
          <ToggleGroupItem value="json">Paste JSON</ToggleGroupItem>
        </ToggleGroup>
        {error ? <Alert variant="danger"><AlertDescription>{error}</AlertDescription></Alert> : null}
        {notice ? <p role="status" className="text-status-ok text-xs">{notice}</p> : null}
        {tab === "json" ? <>
          <Field>
            <FieldLabel htmlFor="descriptor-example-json">Example JSON</FieldLabel>
            <Textarea id="descriptor-example-json" rows={12} className="font-mono" value={json} onChange={event => setJson(event.target.value)} placeholder={'{ "appName": "web", "eventName": "checkout.completed" }'} />
            <FieldDescription>One object or an array of up to 20 objects. Preview only; nothing is sent to ingestion.</FieldDescription>
          </Field>
        </> : <>
          <p className="text-muted-foreground text-xs">{descriptorId ? "Retained examples from the selected descriptor." : "All authorized retained samples, including events with existing descriptors."}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field><FieldLabel htmlFor="sample-paths">Containing field paths</FieldLabel><Input id="sample-paths" value={pathText} onChange={event => setPathText(event.target.value)} placeholder="appName, eventName" /><FieldDescription>Comma-separated paths; other fields can vary.</FieldDescription></Field>
            <Field><FieldLabel htmlFor="sample-search">Search retained JSON</FieldLabel><Input id="sample-search" value={search} onChange={event => setSearch(event.target.value)} placeholder="App, event, or another value" /></Field>
            <Field><FieldLabel htmlFor="sample-group">Group by field</FieldLabel><Input id="sample-group" value={groupBy} onChange={event => setGroupBy(event.target.value)} placeholder="Top-level field set" /></Field>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground text-xs">{groupBy ? `Grouped by ${groupBy}` : "Grouped by top-level fields"} · retained entries, not traffic counts</span>
            <Button variant="ghost" size="sm" disabled={dirty || query.isFetching} onClick={() => { setCursor(undefined); setHistory([]); if (!cursor) void query.refetch(); }}><RefreshCwIcon />Refresh</Button>
          </div>
          {query.error ? <Alert variant="danger"><AlertDescription>Sample search failed. Narrow the search or try again. {query.error.message}</AlertDescription></Alert> : null}
          {busy ? <p role="status" className="text-muted-foreground text-xs">Searching retained samples…</p> : null}
          {groupValue !== undefined ? <div className="flex flex-wrap items-center gap-2"><Button variant="ghost" size="sm" onClick={() => { setGroupValue(undefined); setCursor(undefined); setHistory([]); }}><ArrowLeftIcon />All groups</Button><code className="min-w-0 break-all text-xs">{discoveryGroupLabel(groupLabel ?? groupValue, filters.groupBy)}</code></div> : null}
          <div className="grid gap-1" aria-label="Sample search results" aria-busy={busy}>
            {page?.groups.map(group => <Button key={group.value} variant="outline" className="h-auto min-h-12 justify-between whitespace-normal text-left" disabled={busy} onClick={() => { setGroupValue(group.value); setGroupLabel(group.label); setCursor(undefined); setHistory([]); }}>
              <code className="min-w-0 break-all">{discoveryGroupLabel(group.label ?? group.value, filters.groupBy)}</code><span className="text-muted-foreground flex shrink-0 items-center gap-1 text-xs">{group.entries.toLocaleString()} {group.entries === 1 ? "sample" : "samples"}<ChevronRightIcon /></span>
            </Button>)}
            {page?.examples.map(sample => {
              const reference = `${sample.kind}:${sample.scopeId}:${sample.keyHash}`;
              return <div className="flex min-w-0 items-center gap-3 border-b py-3" key={reference}>
                <div className="grid min-w-0 flex-1 gap-1"><code className="break-all text-xs">{Object.entries(sample.values).map(([path, value]) => `${path}=${value || "missing"}`).join(" · ") || sample.fields.join(" · ") || "Empty object"}</code><span className="text-muted-foreground text-xs">{sample.sourceName} · {new Date(sample.lastSeenAt).toLocaleString()} · {sample.payloadBytes.toLocaleString()} bytes</span></div>
                <Button size="sm" variant="outline" disabled={busy || loadingSample !== null || added.includes(reference)} onClick={() => void addSample(sample)}>{loadingSample === reference ? "Loading…" : added.includes(reference) ? "Added" : "Add example"}</Button>
              </div>;
            })}
            {!busy && !query.error && page && !page.groups.length && !page.examples.length ? <p className="text-muted-foreground py-6 text-sm">No retained examples found. Change the filters or paste JSON.</p> : null}
          </div>
          <div className="flex items-center justify-between gap-2"><Button variant="outline" size="sm" disabled={busy || !history.length} onClick={() => { setCursor(history.at(-1)); setHistory(current => current.slice(0, -1)); }}>Previous</Button><span className="text-muted-foreground text-xs">Page {history.length + 1} · samples can change or expire</span><Button variant="outline" size="sm" disabled={busy || !page?.nextCursor} onClick={() => { setHistory(current => [...current, cursor]); setCursor(page?.nextCursor ?? undefined); }}>Next</Button></div>
        </>}
      </div>
      <DialogFooter className="m-0 rounded-none border-t p-4">
        <Button variant="outline" onClick={onClose}>Done</Button>
        {tab === "json" ? <Button onClick={() => {
          setError(null);
          try { if (onAdd(parseDescriptorExamples(json), "Pasted JSON")) onClose(); }
          catch (cause) { setError(cause instanceof Error ? cause.message : "Could not read the examples."); }
        }}>{subject === "metric" ? "Use examples" : "Add examples"}</Button> : null}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
