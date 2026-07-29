"use client";

import { useMemo } from "react";

import { keyValueText, type CatalogEntry, type CatalogFacet } from "./api";
import { DataTable, type Column } from "./data-table";
import { Badge, EmptyState } from "./primitives";

/**
 * Pick a concrete instance of an event by its key values.
 *
 * This is the interaction the whole sampling redesign exists to enable: a
 * descriptor that indexes by `eventName` and `appName` produces one catalog
 * entry per distinct pair, the distinct values are surfaced as selectable
 * chips, and choosing a row loads that combination's real payload (plan.md
 * § Event Sampling). The old flow offered "the newest N payloads for this
 * descriptor", which showed whatever happened to arrive and never one of each.
 *
 * **The value selection is not necessarily only a view filter.** Narrowing the
 * visible rows is what it does *here*; what it means is the caller's to say.
 * The catalog view uses it to browse. The metric wizard saves it as the
 * association's [index binding](plan.md § Index Bindings) — the values that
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
}) {
  const visible = useMemo(() => {
    const active = Object.entries(selection).filter(([, values]) => values.length > 0);
    if (!active.length) return entries;
    return entries.filter((entry) =>
      active.every(([path, values]) => values.includes(entry.keyValues[path] ?? "")),
    );
  }, [entries, selection]);

  const paths = useMemo(() => facets.map(({ path }) => path), [facets]);

  const columns: Array<Column<CatalogEntry>> = useMemo(
    () => [
      ...paths.map((path) => ({
        header: path || "(root)",
        cell: (entry: CatalogEntry) => {
          const raw = entry.keyValues[path];
          return raw === undefined ? (
            <span className="cell-empty">—</span>
          ) : (
            <span className="mono">{keyValueText(raw)}</span>
          );
        },
      })),
      {
        header: "Last seen",
        cell: (entry: CatalogEntry) => (
          <span className="mono faint">{new Date(entry.lastSeenAt).toLocaleTimeString()}</span>
        ),
      },
      {
        header: "Bytes",
        numeric: true,
        cell: (entry: CatalogEntry) => entry.payloadBytes.toLocaleString(),
      },
    ],
    [paths],
  );

  return (
    <div className="form-rows">
      {facets.length ? (
        <div className="form-rows">
          {caption ? <p className="faint" style={{ fontSize: 11 }}>{caption}</p> : null}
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
            return (
              <div className="field" key={facet.path}>
                <span className="label">
                  {facet.path || "(root)"}
                  <span className="optional">{chosen.length ? `${chosen.length} of ${facet.values.length} selected` : "every value"}</span>
                </span>
                <div className="toolbar" style={{ padding: 0, border: 0, background: "none", minHeight: 0 }}>
                  {values.map(({ value, entries: count }) => {
                    const selected = chosen.includes(value);
                    return (
                      <button
                        key={value}
                        type="button"
                        className="chip"
                        aria-pressed={selected}
                        onClick={() => onSelection({
                          ...selection,
                          [facet.path]: selected
                            ? chosen.filter((item) => item !== value)
                            : [...chosen, value],
                        })}
                      >
                        <span className="mono">{keyValueText(value)}</span>
                        <span className="tally">{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {truncated ? (
        <p className="notice warn">
          <strong>Catalog window is full.</strong>
          <span>
            More combinations exist than this page returned. Narrow with a key value, or key the
            descriptor on a coarser field.
          </span>
        </p>
      ) : null}

      <DataTable
        label="Key combinations"
        columns={columns}
        rows={visible}
        rowKey={(entry) => entry.keyHash}
        selectedKey={selectedKeyHash}
        onSelect={onSelect}
        empty={
          entries.length ? (
            <EmptyState title="No combination matches these values" detail="Deselect a value above." />
          ) : (
            <EmptyState
              title="No retained combinations"
              detail="Nothing has been sampled for this scope yet. Retention must be on, and traffic must have arrived since."
            />
          )
        }
      />
      {visible.length ? (
        <p className="faint" style={{ fontSize: 11 }}>
          {visible.length} of {entries.length} combination{entries.length === 1 ? "" : "s"}
          {selectedKeyHash ? (
            <>
              {" · selected "}
              <Badge tone="info">key {selectedKeyHash.slice(0, 8)}</Badge>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
