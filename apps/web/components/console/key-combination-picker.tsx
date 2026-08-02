"use client";

import { useMemo } from "react";
import type { ColumnDef } from "@tanstack/react-table";

import { keyValueText, type CatalogEntry, type CatalogFacet } from "./api";
import { DataTable } from "./data-table";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

/**
 * Pick a concrete instance of an event by its key values.
 *
 * This is the interaction the whole sampling redesign exists to enable: a
 * descriptor that indexes by `eventName` and `appName` produces one catalog
 * entry per distinct pair, the distinct values are surfaced as selectable
 * chips, and choosing a row loads that combination's real payload (docs/architecture/events.md
 * § Event Sampling). The old flow offered "the newest N payloads for this
 * descriptor", which showed whatever happened to arrive and never one of each.
 *
 * **The value selection is not necessarily only a view filter.** Narrowing the
 * visible rows is what it does *here*; what it means is the caller's to say.
 * The catalog view uses it to browse. The metric wizard saves it as the
 * association's [index binding](docs/architecture/events.md § Index Bindings) — the values that
 * definition is evaluated for — so `caption` exists to let each caller state
 * the consequence in one line rather than leave the operator guessing.
 *
 * The narrowing itself stays client-side over the already-bounded catalog
 * page, so clicking values is instant and cannot fan out into a query per
 * keystroke.
 */
export function KeyCombinationPicker({
  facets,
  entries,
  selectedKeyHash,
  onSelect,
  selection,
  onSelection,
  caption,
  truncated,
  facetDisclosureLabel,
  showSelectionHash = true,
}: {
  facets: readonly CatalogFacet[];
  entries: readonly CatalogEntry[];
  selectedKeyHash: string | null;
  onSelect: (entry: CatalogEntry) => void;
  /** Key path -> chosen JSON-encoded values. Empty array means "every value". */
  selection: Record<string, string[]>;
  onSelection: (selection: Record<string, string[]>) => void;
  /** One line saying what choosing values does in this view. */
  caption?: string;
  truncated?: boolean;
  /**
   * Collapse the facet controls behind a disclosure with this label. The
   * catalog browses by facet, so facets are its primary control; descriptor
   * authoring only needs them when one example is not enough.
   */
  facetDisclosureLabel?: string;
  /** The catalog's diagnostic key hash. Noise while authoring a descriptor. */
  showSelectionHash?: boolean;
}) {
  const visible = useMemo(() => {
    const active = Object.entries(selection).filter(([, values]) => values.length > 0);
    if (!active.length) return entries;
    return entries.filter((entry) =>
      active.every(([path, values]) => values.includes(entry.keyValues[path] ?? "")),
    );
  }, [entries, selection]);

  const paths = useMemo(() => facets.map(({ path }) => path), [facets]);

  const columns = useMemo<ColumnDef<CatalogEntry, unknown>[]>(
    () => [
      ...paths.map((path): ColumnDef<CatalogEntry, unknown> => ({
        id: `key:${path}`,
        header: path || "(root)",
        accessorFn: (entry) => entry.keyValues[path] ?? "",
        cell: ({ row }) => {
          const raw = row.original.keyValues[path];
          return raw === undefined ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <span className="font-mono">{keyValueText(raw)}</span>
          );
        },
      })),
      {
        id: "lastSeen",
        header: "Last seen",
        accessorFn: (entry) => entry.lastSeenAt,
        cell: ({ row }) => (
          <span className="text-muted-foreground font-mono">
            {new Date(row.original.lastSeenAt).toLocaleTimeString()}
          </span>
        ),
      },
      {
        id: "bytes",
        header: "Bytes",
        accessorFn: (entry) => entry.payloadBytes,
        cell: ({ row }) => row.original.payloadBytes.toLocaleString(),
        meta: { numeric: true },
      },
    ],
    [paths],
  );

  const activeValueCount = Object.values(selection).reduce((total, values) => total + values.length, 0);

  const facetControls = facets.length ? (
    <div className="grid gap-3">
      {caption ? <p className="text-muted-foreground text-[11px]">{caption}</p> : null}
      {facets.map((facet) => {
        const chosen = selection[facet.path] ?? [];
        const observed = new Set(facet.values.map(({ value }) => value));
        // A chosen value the catalog no longer observes still gets a chip.
        // Without one it would stay selected, invisible, and unclearable —
        // and in the wizard that is a live binding nobody can see or undo.
        const values = [
          ...facet.values,
          ...chosen.filter((value) => !observed.has(value)).map((value) => ({ value, entries: 0 })),
        ];
        const label = facet.path || "(root)";
        return (
          <div className="grid min-w-0 gap-1" key={facet.path}>
            <span className="flex items-baseline gap-1.5 text-[11.5px] font-medium">
              {label}
              <span className="text-muted-foreground font-mono text-[10px] tracking-[0.08em] uppercase">
                {chosen.length ? `${chosen.length} of ${facet.values.length} selected` : "every value"}
              </span>
            </span>
            {/* Several values on one path narrow to their union, so the group is multi-select. */}
            <ToggleGroup
              aria-label={label}
              multiple
              className="flex-wrap"
              size="sm"
              variant="outline"
              value={chosen}
              onValueChange={(next) => onSelection({ ...selection, [facet.path]: next as string[] })}
            >
              {values.map(({ value, entries: count }) => (
                <ToggleGroupItem key={value} value={value}>
                  <span className="overflow-hidden text-ellipsis whitespace-nowrap font-mono">{keyValueText(value)}</span>
                  <span className="text-muted-foreground text-[10px]">{count}</span>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        );
      })}
    </div>
  ) : null;

  return (
    <div className="grid gap-3">
      {facetControls && facetDisclosureLabel ? (
        <Collapsible className="rounded-lg border">
          <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium">
            <span className="font-mono" aria-hidden="true">›</span>
            {facetDisclosureLabel}
            {activeValueCount ? (
              <Badge variant="info">{activeValueCount} filter{activeValueCount === 1 ? "" : "s"} active</Badge>
            ) : null}
          </CollapsibleTrigger>
          <CollapsibleContent className="grid gap-3 px-3 pb-3">
            {facetControls}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="justify-self-start"
              disabled={activeValueCount === 0}
              onClick={() => onSelection({})}
            >
              Clear filters
            </Button>
          </CollapsibleContent>
        </Collapsible>
      ) : facetControls}

      {truncated ? (
        <Alert variant="warn">
          <AlertTitle>Catalog window is full.</AlertTitle>
          <AlertDescription>
            More combinations exist than this page returned. Narrow with{" "}
            {facetDisclosureLabel ?? "a key value"}, or key the descriptor on a coarser field.
          </AlertDescription>
        </Alert>
      ) : null}

      <DataTable
        label="Key combinations"
        columns={columns}
        rows={visible}
        getRowId={(entry) => entry.keyHash}
        selectedId={selectedKeyHash}
        onSelect={onSelect}
        empty={
          entries.length ? (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>No combination matches these values</EmptyTitle>
                <EmptyDescription>Deselect a value above.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>No retained combinations</EmptyTitle>
                <EmptyDescription>
                  Nothing has been sampled for this scope yet. Retention must be on, and traffic must have arrived since.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )
        }
      />
      {visible.length ? (
        <p className="text-muted-foreground text-[11px]">
          {visible.length} of {entries.length} combination{entries.length === 1 ? "" : "s"}
          {showSelectionHash && selectedKeyHash ? (
            <>
              {" · selected "}
              <Badge variant="info">key {selectedKeyHash.slice(0, 8)}</Badge>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
