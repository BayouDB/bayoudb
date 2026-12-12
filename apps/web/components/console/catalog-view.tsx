"use client";

import dynamic from "next/dynamic";
import { eventMetricSource, type EventMetric } from "@/lib/ui/event-metric";
import { EventFields } from "./event-fields";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { Braces, CodeXml, ChevronLeft, ChevronRight, RefreshCw, Search, Send, X } from "lucide-react";
import { api, catalogBase, decodePayload, keyValueText, type CatalogPayload, type Namespace, type Descriptor } from "./api";
import { CATALOG_EXPLORER_PAGE_SIZE, catalogEntryId, type CatalogExplorerEntry, type CatalogExplorerPage, type CatalogExplorerRequest } from "@/lib/catalog/explorer-contract";
import { DataTable } from "./data-table";
import { PayloadView } from "./payload-view";
import { checkoutJson } from "@/lib/ui/checkout-example";
import { useFirstRun } from "./first-run-provider";
import { Pane, Surface, Toolbar, View, ViewHeader } from "./primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "@/components/ui/combobox";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

const MetricWizard = dynamic(() => import("./metric-wizard").then(m => m.MetricWizard), {
  loading: () => <div className="grid place-items-center"><Spinner aria-label="Opening metric editor" /></div>,
});

type Selection = { kind: "descriptor" | "unmatched"; scopeId: string; keyHash: string; sourceName: string };
type OversizedPayload = { oversized: { keyHash: string; encodedBytes: number } };
function isPayload(value: CatalogPayload | OversizedPayload): value is CatalogPayload { return !("oversized" in value); }
const sampledTime = (value: string) => new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
const message = (error: unknown) => error instanceof Error ? error.message : "Could not load the event catalog.";

export function eventIdentity(entry: Pick<CatalogExplorerEntry, "kind" | "keys">) {
  return entry.keys.length ? entry.keys.map(key => entry.kind === "unmatched" ? key.path : keyValueText(key.value)).join(" · ") : "All matching events";
}
function EmptyState({ title, description }: { title: string; description: string }) {
  return <Empty><EmptyHeader><EmptyTitle>{title}</EmptyTitle><EmptyDescription>{description}</EmptyDescription></EmptyHeader></Empty>;
}

export function CatalogView({ descriptors, canReadDescriptorCatalog, canReadUnmatchedCatalog, canSendTestEvent = false, canCreateDescriptor, canCreateMetric, metricSetup, initialScope, initialDescriptorId, initialKeyHash }: {
  descriptors: Descriptor[];
  canReadDescriptorCatalog: boolean;
  canReadUnmatchedCatalog: boolean;
  canSendTestEvent?: boolean;
  canCreateDescriptor?: boolean;
  canCreateMetric?: boolean;
  metricSetup?: { namespaces: Namespace[]; initialNamespaceId: string; returnTo: string | null; manualUrl?: string };
  initialScope?: "descriptor" | "unmatched";
  initialDescriptorId?: string;
  initialKeyHash?: string;
}) {
  const manualUrl = metricSetup?.manualUrl;
  const [draft, setDraft] = useState<EventMetric | null>(null);
  const journey = useFirstRun();
  const queryClient = useQueryClient();
  const showUnclaimed = initialScope === "unmatched" || (!initialScope && !initialDescriptorId && descriptors.length === 0);
  const defaultScope = canReadUnmatchedCatalog && (showUnclaimed || !canReadDescriptorCatalog) ? "unmatched" : "descriptor";
  const defaultDescriptor = descriptors.find(item => item.id === initialDescriptorId) ?? descriptors[0];
  const [scope, setScope] = useState<CatalogExplorerRequest["scope"]>(defaultScope);
  const [descriptorId, setDescriptorId] = useState(initialDescriptorId ? defaultDescriptor?.id ?? "" : "");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => { const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250); return () => clearTimeout(timer); }, [search]);
  const canRead = canReadDescriptorCatalog || canReadUnmatchedCatalog;
  const [selected, setSelected] = useState<Selection | null>(() => initialKeyHash ? {
    kind: defaultScope, scopeId: defaultScope === "descriptor" ? initialDescriptorId ?? defaultDescriptor?.id ?? "" : "",
    keyHash: initialKeyHash, sourceName: defaultScope === "descriptor" ? defaultDescriptor?.name ?? "Matched event" : "Unclaimed",
  } : null);
  const request = useMemo(() => ({ scope, ...(scope === "descriptor" && descriptorId ? { descriptorId } : {}), search: debouncedSearch }), [scope, descriptorId, debouncedSearch]);
  const requestKey = JSON.stringify(request);
  const [paging, setPaging] = useState<{ key: string; cursors: (string | undefined)[] }>({ key: requestKey, cursors: [undefined] });
  if (paging.key !== requestKey) setPaging({ key: requestKey, cursors: [undefined] });
  const cursors = paging.key === requestKey ? paging.cursors : [undefined];
  const cursor = cursors.at(-1);
  const query = useQuery({
    queryKey: ["control", "catalog-explorer", request, cursor],
    queryFn: ({ signal }) => api<CatalogExplorerPage>("/api/control/sampling/explore", { method: "POST", body: JSON.stringify({ ...request, cursor }), signal }),
    enabled: canRead,
    staleTime: 30_000,
    // Discover the first arriving sample without repeatedly scanning populated catalogs.
    refetchInterval: query => !debouncedSearch && !cursor && query.state.data?.entries.length === 0 ? 5000 : false,
    refetchIntervalInBackground: false,
  });
  const page = query.data;
  const pendingSearch = search.trim() !== debouncedSearch;
  const options = useMemo(() => [{ id: "", name: "All descriptors" }, ...descriptors.map(({ id, name }) => ({ id, name }))], [descriptors]);
  const columns = useMemo<ColumnDef<CatalogExplorerEntry, unknown>[]>(() => [
    { id: "identity", header: "Event identity", enableSorting: false, cell: ({ row: { original: entry } }) => <div className="grid min-w-0 gap-1 py-1">
      <span className="truncate font-mono font-medium" title={eventIdentity(entry)}>{eventIdentity(entry)}{entry.keyCount > entry.keys.length ? ` +${entry.keyCount - entry.keys.length}` : ""}</span>
      <span className="truncate text-[11px] text-muted-foreground">{selected ? `${entry.sourceName} · ` : ""}{entry.kind === "unmatched" ? "Unclaimed event shape" : entry.keys.map(key => key.path).join(" · ") || "No variable identity fields"}</span>
    </div> },
    ...(selected || (scope === "descriptor" && descriptorId) ? [] : [{ id: "source", header: "Descriptor", meta: { width: "24%" }, enableSorting: false, cell: ({ row }: { row: { original: CatalogExplorerEntry } }) => <span className="block max-w-40 truncate" title={row.original.sourceName}>{row.original.sourceName}</span> }]),
    { id: "sampled", header: "Sampled", meta: { width: selected ? "29%" : "25%" }, enableSorting: false, cell: ({ row }) => <time className="block truncate text-muted-foreground" title={sampledTime(row.original.lastSeenAt)} dateTime={row.original.lastSeenAt}>{selected ? new Date(row.original.lastSeenAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : sampledTime(row.original.lastSeenAt)}</time> },
  ], [scope, descriptorId, selected]);
  const base = selected ? catalogBase(selected.kind === "descriptor" ? { kind: "descriptor", descriptorId: selected.scopeId } : { kind: "unmatched" }) : null;
  const validSelection = selected && /^(0|[1-9][0-9]{0,38})$/.test(selected.keyHash)
    && BigInt(selected.keyHash) <= BigInt("340282366920938463463374607431768211455")
    && (selected.kind === "unmatched" ? canReadUnmatchedCatalog : canReadDescriptorCatalog && /^[0-9a-f-]{36}$/i.test(selected.scopeId));
  const payloadQuery = useQuery({
    queryKey: ["control", "catalog-payload", base, selected?.keyHash],
    queryFn: ({ signal }) => api<CatalogPayload | OversizedPayload>(`${base}/${selected!.keyHash}`, { signal }),
    enabled: Boolean(validSelection),
    staleTime: 30_000,
  });
  const data = payloadQuery.data;
  const payload = data && isPayload(data) ? data : null;
  const payloadJson = useMemo(() => payload ? decodePayload(payload) : "", [payload]);
  const resetSelection = () => setSelected(null);
  const refresh = () => {
    setPaging({ key: requestKey, cursors: [undefined] });
    void queryClient.invalidateQueries({ queryKey: ["control", "catalog-explorer", request] });
    if (validSelection) void payloadQuery.refetch();
  };
  const selectionId = selected ? catalogEntryId(selected) : null;

  const descriptor = selected?.kind === "descriptor" ? descriptors.find(d => d.id === selected.scopeId && d.enabled) : undefined;
  const source = useMemo(() => canCreateMetric && metricSetup && descriptor && payload
    ? eventMetricSource(descriptor, payload, payloadJson) : null, [canCreateMetric, metricSetup, descriptor, payload, payloadJson]);
  const entries = page?.entries ?? [];
  const index = entries.findIndex(entry => catalogEntryId(entry) === selectionId);
  const metricParams = new URLSearchParams({ descriptor: selected?.scopeId ?? "", key: selected?.keyHash ?? "" });
  if (manualUrl && metricSetup) {
    metricParams.set("namespace", metricSetup.initialNamespaceId);
    if (metricSetup.returnTo) metricParams.set("returnTo", metricSetup.returnTo);
  }
  if (draft && metricSetup && canCreateMetric && canReadDescriptorCatalog) {
    return <MetricWizard {...metricSetup} descriptors={descriptors} canReadSamples initialAssociation={draft.association}
      quickStart={draft} onCloseQuick={() => setDraft(null)} />;
  }
  return <View>
    <ViewHeader title={manualUrl ? "New metric" : "Event catalog"} caption={manualUrl
      ? "Start with a sample, write an expression or choose matching rules."
      : "Inspect fields, compare samples and turn events into metrics."} actions={<>
      {manualUrl && <>
        <Link className={buttonVariants({ variant: "outline", size: "sm" })} href={manualUrl}>Start with a descriptor</Link>
        {source
          ? <Button variant="secondary" size="sm" onClick={() => setDraft({ ...source, mode: "expression" })}><CodeXml />Write Zen expression</Button>
          : <Link className={buttonVariants({ variant: "secondary", size: "sm" })} href={`${manualUrl}&mode=zen`}><CodeXml />Write Zen expression</Link>}
      </>}
      <Button variant="outline" size="sm" disabled={!canRead || query.isFetching} onClick={refresh} aria-label="Refresh event catalog"><RefreshCw /><span className="hidden sm:inline">Refresh</span></Button>
      {canSendTestEvent ? <Button variant="outline" size="sm" aria-label="Send test event" onClick={() => journey.openSender({ eventJson: payloadJson || journey.seed?.eventJson || checkoutJson, descriptorId: selected?.kind === "descriptor" ? selected.scopeId : null, descriptorName: selected?.kind === "descriptor" ? selected.sourceName : null, keyHash: selected?.keyHash ?? null, requiredSnapshotVersion: null, metric: null, equation: null })}><Send /><span className="hidden md:inline">Send test event</span></Button> : null}
    </>} />
    <div className={selected ? "max-[1099px]:[&>div]:hidden" : ""}><Toolbar>
      <div className="relative min-w-48 flex-1 max-w-xl">
        <Search className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" aria-hidden />
        <Input aria-label="Search events" placeholder="Search event names, key values, or fields…" value={search} maxLength={160} disabled={!canRead} className="pl-8 pr-8" onChange={event => { setSearch(event.target.value); resetSelection(); }} />
        {search ? <Button variant="ghost" size="icon-xs" className="absolute right-1 top-1" aria-label="Clear search" onClick={() => { setSearch(""); resetSelection(); }}><X /></Button> : null}
      </div>
      {!manualUrl && <ToggleGroup aria-label="Catalog scope" value={[scope]} size="sm" variant="outline" spacing={0} onValueChange={([value]) => { if (value) { setScope(value as CatalogExplorerRequest["scope"]); resetSelection(); } }}>
        <ToggleGroupItem value="all" disabled={!canRead}>All events</ToggleGroupItem>
        <ToggleGroupItem value="descriptor" disabled={!canReadDescriptorCatalog}>Matched</ToggleGroupItem>
        <ToggleGroupItem value="unmatched" disabled={!canReadUnmatchedCatalog}>Unclaimed</ToggleGroupItem>
      </ToggleGroup>}
      {scope === "descriptor" ? <Combobox items={options} value={options.find(item => item.id === descriptorId) ?? options[0]} itemToStringLabel={item => item.name} onValueChange={item => { setDescriptorId(item?.id ?? ""); resetSelection(); }}>
        <ComboboxInput aria-label="Filter by descriptor" placeholder="Find a descriptor…" className="w-56" />
        <ComboboxContent><ComboboxEmpty>No descriptors found.</ComboboxEmpty><ComboboxList>{(item: { id: string; name: string }) => <ComboboxItem key={item.id} value={item}>{item.name}</ComboboxItem>}</ComboboxList></ComboboxContent>
      </Combobox> : null}
    </Toolbar></div>
    {!canRead ? <Surface center label="Event catalog access"><EmptyState title="Event catalog access is unavailable" description="You need permission to view matched or unclaimed samples." /></Surface> :
      <Surface label="Event catalog">
        <div className={`grid h-full min-h-0 min-w-0 gap-4 bg-background px-(--gutter) pb-(--gutter) ${selected ? "min-[1100px]:grid-cols-[minmax(0,0.85fr)_minmax(0,1.25fr)]" : "grid-cols-1"}`}>
          <div className={`grid min-h-0 min-w-0 ${selected ? "max-[1099px]:hidden" : ""}`}><Pane title={manualUrl ? "Choose an event" : "Events"} aside={<span className="font-normal text-muted-foreground">Retained samples · 50 per page</span>}>
            <div className="flex h-full min-h-0 min-w-0 flex-col">
              {query.isError ? <Alert variant="danger" className="m-3"><AlertDescription>{message(query.error)} <Button size="xs" variant="outline" onClick={() => void query.refetch()}>Retry</Button></AlertDescription></Alert> : null}
              <div aria-busy={query.isFetching || pendingSearch} className={`min-h-0 flex-1 overflow-auto ${pendingSearch ? "opacity-50 pointer-events-none" : ""}`}>
                {query.isLoading ? <div className="grid min-h-56 place-items-center"><Spinner aria-label="Loading event catalog" /></div> : query.isError && !page ? null : <DataTable inset tableClassName="table-fixed" label="Events" rows={page?.entries ?? []} columns={columns} getRowId={catalogEntryId} selectedId={selectionId} onSelect={pendingSearch ? undefined : setSelected} empty={<EmptyState title={debouncedSearch ? "No events match your search" : "No retained events"} description={debouncedSearch ? "Try another event name or field, or broaden the descriptor and scope filters." : manualUrl ? "Choose Start with a descriptor to define a metric without a sample. You can paste a test event in the editor." : "Send a test event and refresh. If nothing appears, check your filters and confirm that sampling is enabled on the engine."} />} />}
              </div>
              <div className="flex shrink-0 items-center gap-2 border-t px-3 py-2 text-xs">
                <span className="text-muted-foreground" role="status">{query.isFetching || pendingSearch ? "Loading events…" : page?.entries.length ? `Showing ${(cursors.length - 1) * CATALOG_EXPLORER_PAGE_SIZE + 1}–${(cursors.length - 1) * CATALOG_EXPLORER_PAGE_SIZE + page.entries.length}${page.nextCursor ? " · more available" : ""}` : "0 events"}</span>
                <span className="ml-auto" />
                <Button size="xs" variant="outline" disabled={cursors.length === 1 || query.isFetching || pendingSearch} onClick={() => { setPaging({ key: requestKey, cursors: cursors.slice(0, -1) }); resetSelection(); }}><ChevronLeft />Previous</Button>
                <Button size="xs" variant="outline" disabled={!page?.nextCursor || query.isFetching || pendingSearch} onClick={() => { setPaging({ key: requestKey, cursors: [...cursors, page!.nextCursor!] }); resetSelection(); }}>Next<ChevronRight /></Button>
              </div>
              <p className="shrink-0 px-3 pb-3 text-[11px] text-muted-foreground">Search covers retained identities and field names. Each row is a sample, not a count of incoming events.</p>
            </div>
          </Pane></div>
          {selected ? <Pane title="Event details" aside={<div className="flex items-center gap-1">
            {index >= 0 && <>
              <Button size="icon-xs" variant="ghost" aria-label="Previous sample" disabled={index === 0} onClick={() => setSelected(entries[index - 1]!)}><ChevronLeft /></Button>
              <span className="text-[11px] font-normal tabular-nums text-muted-foreground">{index + 1} / {entries.length}</span>
              <Button size="icon-xs" variant="ghost" aria-label="Next sample" disabled={!entries[index + 1]} onClick={() => setSelected(entries[index + 1]!)}><ChevronRight /></Button>
            </>}
            <Button size="icon-xs" variant="ghost" aria-label="Close event details" onClick={resetSelection}><X /></Button></div>} pad>
            {!validSelection || payloadQuery.isError ? <div className="grid gap-3"><EmptyState title="Requested retained sample is unavailable" description={payloadQuery.isError ? message(payloadQuery.error) : "This link does not identify an accessible sample."} />{validSelection ? <Button variant="outline" size="sm" onClick={() => void payloadQuery.refetch()}>Retry payload</Button> : null}</div> : payloadQuery.isLoading ? <Spinner aria-label="Loading retained payload" /> : data && "oversized" in data ? <EmptyState title="Payload is too large to display" description={`${data.oversized.encodedBytes.toLocaleString()} encoded bytes exceed the response limit.`} /> : payload ? <div className="grid min-w-0 gap-4">
              <div className="flex flex-wrap items-center gap-2"><Braces className="size-4 text-muted-foreground" /><div className="grid min-w-0 flex-1 gap-1"><h2 className="truncate font-mono text-sm font-medium">{eventIdentity({ kind: selected.kind, keys: Object.entries(payload.keyValues).sort(([left], [right]) => left.localeCompare(right)).slice(0, 3).map(([path, value]) => ({ path, value: value.slice(0, 256) })) })}</h2><span className="text-xs text-muted-foreground">{selected.sourceName}</span></div><Badge variant={selected.kind === "unmatched" ? "warn" : "off"}>{selected.kind === "unmatched" ? "Unclaimed" : "Matched"}</Badge></div>
              {selected.kind === "unmatched"
                ? canCreateDescriptor && <div className="grid gap-2 justify-items-start">
                    <p className="text-xs text-muted-foreground">No descriptor matches this shape yet. Choose the fields that identify events like this one.</p>
                    <Link className={buttonVariants({ size: "sm" })} href={`/descriptors/new?source=unmatched&key=${selected.keyHash}`}>Create descriptor from event</Link>
                  </div>
                : canCreateMetric && descriptor && <div className="flex flex-wrap items-center gap-2">
                    {source && <>
                      <Button size="sm" variant="secondary" onClick={() => setDraft({ ...source, mode: "expression" })}><CodeXml />Zen expression</Button>
                      <Button size="sm" variant="outline" onClick={() => setDraft({ ...source, mode: "count" })}>Count events</Button>
                    </>}
                    <Link className={buttonVariants({ size: "sm", variant: "outline" })} href={`/metrics/new?${metricParams}`}>Edit matching rules</Link>
                    {metricSetup && !source && <p className="text-xs text-muted-foreground">This sample cannot be used directly. Check the sample size and matching rules.</p>}
                  </div>}
              <Tabs key={selectionId} defaultValue="fields" className="min-w-0">
                <TabsList><TabsTrigger value="fields">Fields</TabsTrigger><TabsTrigger value="payload">Payload</TabsTrigger><TabsTrigger value="details">Identity & retention</TabsTrigger></TabsList>
                <TabsContent value="fields"><EventFields json={payloadJson} onMeasure={source ? field => setDraft({ ...source, mode: "field", field }) : undefined} /></TabsContent>
                <TabsContent value="payload"><PayloadView json={payloadJson} label="Retained event payload" /></TabsContent>
                <TabsContent value="details"><div className="grid gap-4 text-xs">
                  <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] gap-x-4 gap-y-3">{Object.entries(payload.keyValues).map(([path, value]) => <div key={path} className="contents"><dt className="break-words font-mono text-muted-foreground">{path || "Shape"}</dt><dd className="break-all font-mono">{value}</dd></div>)}</dl>
                  <dl className="grid gap-2 border-t pt-3"><dt className="text-muted-foreground">Sampled</dt><dd><time dateTime={payload.sampledAt}>{sampledTime(payload.sampledAt)}</time></dd><dt className="text-muted-foreground">Expires</dt><dd><time dateTime={payload.expiresAt}>{sampledTime(payload.expiresAt)}</time></dd><dt className="text-muted-foreground">Sample identity</dt><dd className="break-all font-mono">{selected.keyHash}</dd></dl>
                  <p className="text-muted-foreground">One representative payload per identity. Samples may expire or be replaced as new traffic arrives.</p>
                </div></TabsContent>
              </Tabs>
            </div> : null}
          </Pane> : null}
        </div>
      </Surface>}
  </View>;
}
