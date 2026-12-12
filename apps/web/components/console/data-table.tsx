"use client";

import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type RowData,
  type SortingState,
} from "@tanstack/react-table";
import { ChevronDown, ChevronsUpDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";

import { cn } from "@/lib/utils";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

declare module "@tanstack/react-table" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the module's own generics.
  interface ColumnMeta<TData extends RowData, TValue> {
    /** Right-align and tabular-align: use for every count, size, and duration. */
    numeric?: boolean;
    /** Right-align without tabular numerals: use for a trailing action group. */
    actions?: boolean;
    width?: string;
  }
}

/**
 * The only table in the console.
 *
 * Sticky header, one selected row highlighted, and click-to-sort headers.
 * Rows are made selectable by passing `onSelect`, which also makes them
 * keyboard-reachable — a table an operator can only drive with a mouse is not
 * finished.
 */
export function DataTable<T>({
  columns,
  rows,
  getRowId,
  selectedId,
  onSelect,
  rowMuted,
  empty,
  label,
  initialSorting,
  pageSize,
  inset = false,
  tableClassName,
}: {
  columns: ColumnDef<T, unknown>[];
  rows: readonly T[];
  getRowId: (row: T) => string;
  selectedId?: string | null;
  onSelect?: (row: T) => void;
  rowMuted?: (row: T) => boolean;
  empty: React.ReactNode;
  label: string;
  initialSorting?: SortingState;
  /** Render large result sets in bounded pages while preserving client sorting. */
  pageSize?: number;
  inset?: boolean;
  tableClassName?: string;
}) {
  const [sorting, setSorting] = React.useState<SortingState>(initialSorting ?? []);
  const [pagination, setPagination] = React.useState({ pageIndex: 0, pageSize: pageSize ?? Math.max(rows.length, 1) });
  const data = React.useMemo(() => rows as T[], [rows]);

  const table = useReactTable({
    data,
    columns,
    getRowId,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    ...(pageSize ? { getPaginationRowModel: getPaginationRowModel() } : {}),
    state: { sorting, pagination },
    onSortingChange: setSorting,
    onPaginationChange: setPagination,
  });

  if (!rows.length) {
    return <div className="p-4">{empty}</div>;
  }

  const pageRows = table.getRowModel().rows;
  const start = pagination.pageIndex * pagination.pageSize + 1;
  const end = Math.min(start + pageRows.length - 1, rows.length);

  return (
    <div className={cn("grid min-w-0 overflow-hidden bg-card", !inset && "rounded-lg border")}>
      <Table aria-label={label} className={cn("text-xs", columns.some(column => column.meta?.actions) && "record-table", tableClassName)}>
      <TableHeader className="bg-surface-raised sticky top-0 z-10">
        <TableRow>
          {table.getHeaderGroups()[0]?.headers.map((header) => {
            const meta = header.column.columnDef.meta;
            const sortable = header.column.getCanSort();
            const direction = header.column.getIsSorted();
            const content = header.isPlaceholder
              ? null
              : flexRender(header.column.columnDef.header, header.getContext());
            return (
              <TableHead
                key={header.id}
                scope="col"
                aria-sort={direction ? direction === "asc" ? "ascending" : "descending" : undefined}
                className={cn(
                  "text-muted-foreground h-10 px-3 text-xs font-medium",
                  meta?.numeric && "text-right",
                  meta?.actions && "text-right",
                )}
                style={meta?.width ? { width: meta.width } : undefined}
              >
                {sortable ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className={cn(
                      "-mx-2 h-7 px-2 text-xs font-medium",
                      meta?.numeric || meta?.actions ? "flex-row-reverse" : "",
                    )}
                    onClick={header.column.getToggleSortingHandler()}
                  >
                    {content}
                    {direction === "asc" ? (
                      <ChevronUp className="size-3" aria-hidden="true" />
                    ) : direction === "desc" ? (
                      <ChevronDown className="size-3" aria-hidden="true" />
                    ) : (
                      <ChevronsUpDown className="size-3 opacity-40" aria-hidden="true" />
                    )}
                  </Button>
                ) : (
                  content
                )}
              </TableHead>
            );
          })}
        </TableRow>
      </TableHeader>
      <TableBody>
        {pageRows.map((row) => {
          const selected = selectedId !== undefined && selectedId === row.id;
          return (
            <TableRow
              key={row.id}
              data-selected={selected || undefined}
              data-muted={rowMuted?.(row.original) ? "true" : undefined}
              aria-selected={selectedId === undefined ? undefined : selected}
              tabIndex={onSelect ? 0 : undefined}
              className={cn(
                "data-[muted=true]:text-muted-foreground",
                onSelect && "cursor-pointer",
                selected && "bg-accent shadow-[inset_3px_0_var(--ring)]",
              )}
              onClick={onSelect ? () => onSelect(row.original) : undefined}
              onKeyDown={
                onSelect
                  ? (event) => {
                      if (event.currentTarget !== event.target) return;
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      onSelect(row.original);
                    }
                  : undefined
              }
            >
              {row.getVisibleCells().map((cell) => {
                const meta = cell.column.columnDef.meta;
                return (
                  <TableCell
                    key={cell.id}
                    data-label={typeof cell.column.columnDef.header === "string" ? cell.column.columnDef.header : undefined}
                    className={cn(
                      "px-3 py-3",
                      meta?.numeric && "text-right font-mono tabular-nums",
                      meta?.actions && "text-right",
                    )}
                  >
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                );
              })}
            </TableRow>
          );
        })}
      </TableBody>
      </Table>
      {pageSize && table.getPageCount() > 1 ? (
        <div className="flex items-center gap-2 border-t px-2 py-1.5 text-xs">
          <span className="text-muted-foreground" role="status">
            Rows {start}–{end} of {rows.length.toLocaleString()}
          </span>
          <span className="ml-auto" />
          <Button type="button" variant="outline" size="xs" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()}>
            Previous
          </Button>
          <Button type="button" variant="outline" size="xs" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()}>
            Next
          </Button>
        </div>
      ) : null}
    </div>
  );
}
