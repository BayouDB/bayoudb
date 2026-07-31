"use client";

import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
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
}) {
  const [sorting, setSorting] = React.useState<SortingState>(initialSorting ?? []);
  const data = React.useMemo(() => rows as T[], [rows]);

  const table = useReactTable({
    data,
    columns,
    getRowId,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    state: { sorting },
    onSortingChange: setSorting,
  });

  if (!rows.length) {
    return <div className="p-4">{empty}</div>;
  }

  return (
    <Table aria-label={label} className="text-xs">
      <TableHeader className="bg-background sticky top-0 z-10">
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
                className={cn(
                  "text-muted-foreground h-8 text-[11px] font-medium tracking-wide uppercase",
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
                      "-mx-2 h-7 px-2 text-[11px] font-medium tracking-wide uppercase",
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
        {table.getRowModel().rows.map((row) => {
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
                selected && "bg-muted",
              )}
              onClick={onSelect ? () => onSelect(row.original) : undefined}
              onKeyDown={
                onSelect
                  ? (event) => {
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
                    className={cn(
                      "px-2 py-1.5",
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
  );
}
