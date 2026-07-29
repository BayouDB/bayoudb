"use client";

import type { ReactNode } from "react";

export type Column<T> = {
  /** Column header. Rendered uppercase and monospace by the stylesheet. */
  header: string;
  cell: (row: T) => ReactNode;
  /** Right-align and tabular-align: use for every count, size, and duration. */
  numeric?: boolean;
  /** Right-align without tabular numerals: use for a trailing action group. */
  actions?: boolean;
  width?: string;
};

/**
 * The only table in the console.
 *
 * Sticky header, 30px rows, one selected row highlighted with an accent edge.
 * Rows are made selectable by passing `onSelect`, which also makes them
 * keyboard-reachable — a table an operator can only drive with a mouse is not
 * finished.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  selectedKey,
  onSelect,
  rowClass,
  empty,
  label,
}: {
  columns: ReadonlyArray<Column<T>>;
  rows: readonly T[];
  rowKey: (row: T) => string;
  selectedKey?: string | null;
  onSelect?: (row: T) => void;
  rowClass?: (row: T) => string | undefined;
  empty: ReactNode;
  label: string;
}) {
  if (!rows.length) return <div className="table-empty">{empty}</div>;
  return (
    <table className="table" aria-label={label}>
      <thead>
        <tr>
          {columns.map((column) => (
            <th
              key={column.header}
              scope="col"
              className={column.numeric ? "num" : column.actions ? "actions" : undefined}
              style={column.width ? { width: column.width } : undefined}
            >
              {column.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const key = rowKey(row);
          const classes = [
            onSelect ? "selectable" : "",
            selectedKey === key ? "selected" : "",
            rowClass?.(row) ?? "",
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <tr
              key={key}
              className={classes || undefined}
              aria-selected={selectedKey === undefined ? undefined : selectedKey === key}
              tabIndex={onSelect ? 0 : undefined}
              onClick={onSelect ? () => onSelect(row) : undefined}
              onKeyDown={
                onSelect
                  ? (event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      onSelect(row);
                    }
                  : undefined
              }
            >
              {columns.map((column) => (
                <td
                  key={column.header}
                  className={column.numeric ? "num" : column.actions ? "actions" : undefined}
                >
                  {column.cell(row)}
                </td>
              ))}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
