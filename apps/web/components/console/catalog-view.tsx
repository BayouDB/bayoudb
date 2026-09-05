"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  api,
  catalogBase,
  decodePayload,
  keyValueText,
  type CatalogPage,
  type CatalogPayload,
  type Descriptor,
} from "./api";
import { KeyCombinationPicker } from "./key-combination-picker";
import { PayloadView } from "./payload-view";
import { useFirstRun } from "./first-run-provider";
import { Pane, Split, Surface, Toolbar, View, ViewHeader } from "./primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

type CatalogScope = "descriptor" | "unmatched";
type OversizedPayload = { oversized: { keyHash: string; encodedBytes: number } };

function isOversizedPayload(r: CatalogPayload | OversizedPayload): r is OversizedPayload {
  return "oversized" in r;
}

/** Distinguishes a retained payload from the "too large to retain" sentinel. */
function isCatalogPayload(r: CatalogPayload | OversizedPayload): r is CatalogPayload {
  return !("oversized" in r);
}

/** The catalog surfaces server failures as one line; the cause carries the words when it has them. */
function errorText(cause: unknown, fallback: string): string | null {
  if (!cause) return null;
  return cause instanceof Error ? cause.message : fallback;
}

const FIELD_GRID = "grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3";

export function CatalogView({
  descriptors,
  canReadDescriptorCatalog,
  canReadUnmatchedCatalog,
  canSendTestEvent = false,
  initialScope,
  initialDescriptorId,
  initialKeyHash,
}: {
  descriptors: Descriptor[];
  canReadDescriptorCatalog: boolean;
  canReadUnmatchedCatalog: boolean;
  canSendTestEvent?: boolean;
  initialScope?: CatalogScope;
  initialDescriptorId?: string;
  initialKeyHash?: string;
}) {
  const journey = useFirstRun();
  const permittedInitialScope: CatalogScope = initialScope === "descriptor" && canReadDescriptorCatalog
    ? "descriptor"
    : initialScope === "unmatched" && canReadUnmatchedCatalog
      ? "unmatched"
      : canReadDescriptorCatalog ? "descriptor" : "unmatched";
  const [scope, setScope] = useState<CatalogScope>(permittedInitialScope);
  const [descriptorId, setDescriptorId] = useState(
    descriptors.some(({ id }) => id === initialDescriptorId) ? initialDescriptorId! : descriptors[0]?.id ?? "",
  );

  const descriptor = descriptors.find(({ id }) => id === descriptorId) ?? null;
  const canReadScope = scope === "descriptor" ? canReadDescriptorCatalog : canReadUnmatchedCatalog;
  const scopeBase = useMemo(() => {
    if (scope === "descriptor") return descriptorId ? catalogBase({ kind: "descriptor", descriptorId }) : null;
    return catalogBase({ kind: "unmatched" });
  }, [descriptorId, scope]);

  const [catalogState, setCatalogState] = useState<{
    scopeBase: string | null;
    selectedKeyHash: string | null;
    filters: Record<string, string[]>;
  }>(() => ({ scopeBase, selectedKeyHash: initialKeyHash ?? null, filters: {} }));
  // Selection and value filters only name things in one catalog. As scope
  // changes we reset to a clean state — set during render rather than via an
  // effect, see https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes
  if (catalogState.scopeBase !== scopeBase) {
    setCatalogState({ scopeBase, selectedKeyHash: null, filters: {} });
  }
  const { selectedKeyHash, filters } = catalogState;

  const catalogQuery = useQuery({
    queryKey: ["control", "catalog", scopeBase, 200],
    queryFn: () => api<CatalogPage>(`${scopeBase}?limit=200`),
    enabled: Boolean(scopeBase) && canReadScope,
    refetchInterval: 1_000,
    refetchIntervalInBackground: false,
  });
  const page = catalogQuery.data ?? null;

  // The first combination is what an operator wants nine times in ten, so it is
  // selected by derivation — no effect that has to race the fetch it depends on.
  const chosenEntry = selectedKeyHash
    ? page?.entries.find((entry) => entry.keyHash === selectedKeyHash)
    : null;
  const selected = selectedKeyHash ? chosenEntry ?? null : page?.entries[0] ?? null;
  const activeKeyHash = selected?.keyHash ?? null;

  const payloadQuery = useQuery({
    queryKey: ["control", "catalog-payload", scopeBase, activeKeyHash],
    queryFn: () => api<CatalogPayload | OversizedPayload>(`${scopeBase}/${activeKeyHash}`),
    enabled: Boolean(scopeBase) && Boolean(activeKeyHash) && canReadScope,
  });
  const data = payloadQuery.data ?? null;
  const oversized = data && isOversizedPayload(data) ? data.oversized : null;
  const payload = data && isCatalogPayload(data) ? data : null;
  const payloadJson = useMemo(() => (payload ? decodePayload(payload) : ""), [payload]);

  const catalogError = errorText(catalogQuery.error, "Could not load the event catalog.");
  const payloadError = errorText(payloadQuery.error, "Could not load the retained payload.");
  const error = catalogError ?? payloadError;

  const scopeCaption = scope === "descriptor"
    ? descriptor ? `${descriptor.name} · matched traffic` : "matched traffic"
    : "unclaimed traffic grouped by shape";

  return (
    <View>
      <ViewHeader
        title="Event catalog"
        caption={scopeCaption}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="Refresh event catalog"
              disabled={catalogQuery.isFetching || !scopeBase || !canReadScope}
              onClick={() => {
                void catalogQuery.refetch();
                if (activeKeyHash) void payloadQuery.refetch();
              }}
            >
              Refresh
            </Button>
            {canSendTestEvent ? (
              <Button
                type="button"
                size="sm"
                onClick={() => journey.openSender({
                  eventJson: payloadJson || journey.seed?.eventJson || "{}",
                  descriptorId: scope === "descriptor" ? descriptor?.id ?? null : null,
                  descriptorName: scope === "descriptor" ? descriptor?.name ?? null : null,
                  keyHash: selected?.keyHash ?? null,
                  requiredSnapshotVersion: null,
                  metric: null,
                  equation: null,
                })}
              >
                Send test event
              </Button>
            ) : null}
          </>
        }
      />
      <Toolbar>
        <ToggleGroup
          aria-label="Catalog scope"
          value={[scope]}
          onValueChange={([next]) => { if (next) setScope(next as CatalogScope); }}
          size="sm"
          variant="outline"
          spacing={0}
        >
          <ToggleGroupItem value="descriptor" disabled={!canReadDescriptorCatalog}>Matched</ToggleGroupItem>
          <ToggleGroupItem value="unmatched" disabled={!canReadUnmatchedCatalog}>Unclaimed</ToggleGroupItem>
        </ToggleGroup>
        {scope === "descriptor" ? (
          <>
            <Label htmlFor="catalog-descriptor">Descriptor</Label>
            <Select items={descriptors.map((item) => ({ value: item.id, label: item.name }))} value={descriptorId} onValueChange={(value) => { if (value) setDescriptorId(value); }}>
              <SelectTrigger id="catalog-descriptor" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {descriptors.map((item) => <SelectItem key={`value:${item.id}`} value={item.id}>{item.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </>
        ) : null}
        <span className="ml-auto" />
        <span className="text-muted-foreground">Combinations</span>
        <span className="font-mono tabular-nums">{page?.entries.length ?? 0}</span>
        {page?.truncated ? <Badge variant="warn">first {page.limit}</Badge> : null}
      </Toolbar>
      {!canReadDescriptorCatalog && !canReadUnmatchedCatalog ? (
        <Surface center label="Event catalog access">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Event catalog access is unavailable</EmptyTitle>
              <EmptyDescription>
                This session is missing descriptor_samples:read and unmatched_samples:read.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      ) : scope === "descriptor" && descriptors.length === 0 ? (
        <Surface center label="Event catalog">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No descriptors yet</EmptyTitle>
              <EmptyDescription>Create a descriptor before browsing matched key combinations.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Link className={buttonVariants({ size: "sm" })} href="/descriptors/new">New descriptor</Link>
            </EmptyContent>
          </Empty>
        </Surface>
      ) : !canReadScope ? (
        <Surface center label="Event catalog access">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{`${scope === "descriptor" ? "Matched" : "Unclaimed"} catalog access is unavailable`}</EmptyTitle>
              <EmptyDescription>
                {`This session is missing ${scope === "descriptor" ? "descriptor_samples:read" : "unmatched_samples:read"}.`}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      ) : catalogQuery.isLoading && !page ? (
        <Surface center label="Event catalog">
          <Spinner aria-label="Loading event catalog" />
        </Surface>
      ) : catalogError && !page ? (
        <Surface center label="Event catalog error">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>The event catalog could not be loaded</EmptyTitle>
              <EmptyDescription>{catalogError}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      ) : page && page.entries.length === 0 ? (
        <Surface center label="Event catalog">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {scope === "descriptor" ? "No retained key combinations" : "No unclaimed traffic retained"}
              </EmptyTitle>
              <EmptyDescription>
                {scope === "descriptor"
                  ? "Enable retention for this descriptor and send a matching event."
                  : "Enable unmatched retention in Settings and send an event that no descriptor claims."}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              {scope === "descriptor"
                ? descriptor ? (
                  <Link className={buttonVariants({ variant: "outline", size: "sm" })} href={`/descriptors/${descriptor.id}`}>
                    Review retention
                  </Link>
                ) : null
                : (
                  <Link className={buttonVariants({ variant: "outline", size: "sm" })} href="/settings">
                    Open settings
                  </Link>
                )}
            </EmptyContent>
          </Empty>
        </Surface>
      ) : (
        <Surface label="Event catalog">
          <Split weight="wide-left">
            <Pane title="Key combinations" aside={page?.truncated ? <Badge variant="warn">truncated</Badge> : null} pad>
              {error ? <Alert variant="danger"><AlertDescription>{error}</AlertDescription></Alert> : null}
              <KeyCombinationPicker
                facets={page?.facets ?? []}
                entries={page?.entries ?? []}
                selectedKeyHash={selected?.keyHash ?? null}
                onSelect={(entry) => setCatalogState({
                  ...catalogState,
                  selectedKeyHash: entry.keyHash,
                })}
                selection={filters}
                onSelection={(selection) => setCatalogState({ ...catalogState, filters: selection })}
                caption="Choosing values narrows this page to the matching combinations."
                truncated={page?.truncated}
              />
            </Pane>
            <Pane
              title="Retained payload"
              aside={selected ? <code className="block max-w-40 truncate font-mono" title={selected.keyHash}>{selected.keyHash}</code> : null}
              pad
            >
              {selectedKeyHash && page && !chosenEntry ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>Requested retained sample is unavailable</EmptyTitle>
                    <EmptyDescription>It may have expired, been removed, or never belonged to this visible catalog.</EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent><Button type="button" variant="outline" size="sm" onClick={() => setCatalogState({ ...catalogState, selectedKeyHash: null })}>Show latest sample</Button></EmptyContent>
                </Empty>
              ) : !selected ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>Select a key combination</EmptyTitle>
                    <EmptyDescription>One recent real payload is retained for each combination.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : payloadQuery.isLoading ? (
                <Spinner aria-label="Loading retained payload" />
              ) : oversized ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>Payload is too large to display</EmptyTitle>
                    <EmptyDescription>
                      {`${oversized.encodedBytes.toLocaleString()} encoded bytes exceed the response limit.`}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : payload ? (
                <div className="grid gap-3">
                  <div className={FIELD_GRID}>
                    {Object.entries(payload.keyValues).map(([path, value]) => (
                      <div className="grid min-w-0 gap-1" key={path}>
                        <span className="text-[11.5px] font-medium"><code className="font-mono">{path || "(shape)"}</code></span>
                        <span className="font-mono text-xs">{keyValueText(value)}</span>
                      </div>
                    ))}
                  </div>
                  <div className={FIELD_GRID}>
                    <div className="grid min-w-0 gap-1">
                      <span className="text-[11.5px] font-medium">Sampled</span>
                      <time className="text-xs" dateTime={payload.sampledAt}>{new Date(payload.sampledAt).toLocaleString()}</time>
                    </div>
                    <div className="grid min-w-0 gap-1">
                      <span className="text-[11.5px] font-medium">Expires</span>
                      <time className="text-xs" dateTime={payload.expiresAt}>{new Date(payload.expiresAt).toLocaleString()}</time>
                    </div>
                    <div className="grid min-w-0 gap-1">
                      <span className="text-[11.5px] font-medium">Payload size</span>
                      <span className="font-mono text-xs tabular-nums">{selected.payloadBytes.toLocaleString()} B</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {scope === "unmatched" ? (
                      <Link
                        className={buttonVariants({ size: "sm" })}
                        href={`/descriptors/new?source=unmatched&key=${selected.keyHash}`}
                      >
                        Claim this traffic
                      </Link>
                    ) : descriptor ? (
                      <Link
                        className={buttonVariants({ size: "sm" })}
                        href={`/metrics/new?descriptor=${descriptor.id}&key=${selected.keyHash}`}
                      >
                        Create metric from event
                      </Link>
                    ) : null}
                  </div>
                  <PayloadView json={payloadJson} label="Retained event payload" />
                </div>
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>Payload unavailable</EmptyTitle>
                    <EmptyDescription>{payloadError ?? "Select the combination again to retry."}</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </Pane>
          </Split>
        </Surface>
      )}
    </View>
  );
}
