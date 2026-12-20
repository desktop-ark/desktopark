"use client";

import { useState, useMemo } from "react";
import { ChevronUp, ChevronDown, ChevronsUpDown } from "lucide-react";
import { cn } from "@/lib/utils";

// Max rows per page (always have limits)
const PAGE_SIZE = 100;

export interface Column<T> {
  key: string;
  header: string;
  sortable?: boolean;
  className?: string;
  /** Optional per-row cell class (e.g. tint the cell for an occupied desktop). */
  cellClassName?: (row: T) => string | undefined;
  render: (row: T) => React.ReactNode;
}

interface DataTableProps<T> {
  columns: Column<T>[];
  data: T[];
  keyExtractor: (row: T) => string | number;
  emptyMessage?: string;
  pageSize?: number;
  /** Optional per-row class (e.g. dim a row that's mid-delete). */
  rowClassName?: (row: T) => string | undefined;
  /** Tighter rows — for log-style tables where compactness beats breathing room. */
  dense?: boolean;
  /**
   * Column to sort by on first render. Must be a key the row object actually carries —
   * the comparator reads `row[key]`, so a decorative column key (one that exists only to
   * label a header) silently sorts nothing.
   */
  defaultSortKey?: string;
  /** Direction for defaultSortKey. Defaults to "desc" — newest/highest first. */
  defaultSortDir?: "asc" | "desc";
}

type SortDir = "asc" | "desc" | null;

export function DataTable<T>({
  columns,
  data,
  keyExtractor,
  emptyMessage = "No data found",
  pageSize = PAGE_SIZE,
  rowClassName,
  dense = false,
  defaultSortKey,
  defaultSortDir = "desc",
}: DataTableProps<T>) {
  const headPad = dense ? "px-3 py-2" : "px-4 py-3";
  const cellPad = dense ? "px-3 py-1.5" : "px-4 py-3";
  // Seeds the state only — the user can re-sort or clear it exactly as before.
  const [sortKey, setSortKey] = useState<string | null>(defaultSortKey ?? null);
  const [sortDir, setSortDir] = useState<SortDir>(defaultSortKey ? defaultSortDir : null);
  const [page, setPage] = useState(0);

  const sorted = useMemo(() => {
    if (!sortKey || !sortDir) return data;
    const col = columns.find((c) => c.key === sortKey);
    if (!col) return data;
    return [...data].sort((a, b) => {
      const aVal = (a as Record<string, unknown>)[sortKey];
      const bVal = (b as Record<string, unknown>)[sortKey];
      if (aVal == null && bVal == null) return 0;
      if (aVal == null) return 1;
      if (bVal == null) return -1;
      if (typeof aVal === "number" && typeof bVal === "number") {
        return sortDir === "asc" ? aVal - bVal : bVal - aVal;
      }
      const cmp = String(aVal).localeCompare(String(bVal));
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [data, sortKey, sortDir, columns]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const pageData = sorted.slice(page * pageSize, (page + 1) * pageSize);

  const handleSort = (key: string) => {
    if (sortKey === key) {
      if (sortDir === "asc") setSortDir("desc");
      else if (sortDir === "desc") {
        setSortKey(null);
        setSortDir(null);
      }
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
    setPage(0);
  };

  return (
    <div className="overflow-hidden rounded-[var(--r-lg)] border border-border-soft bg-card shadow-[var(--shadow-sm)]">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            {/* ARK "eyebrow" header — Space Mono, uppercase, tracked out */}
            <tr className="border-b border-border bg-muted">
              {columns.map((col) => (
                <th
                  key={col.key}
                  className={cn(
                    headPad,
                    "text-left font-mono text-[11px] font-bold uppercase tracking-[0.14em] text-muted-foreground",
                    col.sortable && "cursor-pointer select-none transition-colors hover:text-foreground",
                    col.className
                  )}
                  onClick={col.sortable ? () => handleSort(col.key) : undefined}
                >
                  <span className="inline-flex items-center gap-1.5">
                    {col.header}
                    {col.sortable && (
                      <span
                        className={cn(
                          "transition-colors",
                          sortKey === col.key ? "text-teal" : "text-muted-foreground/40"
                        )}
                      >
                        {sortKey === col.key ? (
                          sortDir === "asc" ? (
                            <ChevronUp className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )
                        ) : (
                          <ChevronsUpDown className="h-3.5 w-3.5" />
                        )}
                      </span>
                    )}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageData.length === 0 ? (
              <tr>
                <td
                  colSpan={columns.length}
                  className="px-4 py-12 text-center font-mono text-xs uppercase tracking-[0.14em] text-muted-foreground"
                >
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              pageData.map((row) => (
                <tr
                  key={keyExtractor(row)}
                  className={cn(
                    "border-b border-border-soft transition-colors last:border-0 even:bg-muted/40 hover:!bg-[var(--primary-soft)]",
                    rowClassName?.(row)
                  )}
                >
                  {columns.map((col) => (
                    <td
                      key={col.key}
                      className={cn(
                        cellPad,
                        "text-card-foreground",
                        col.className,
                        col.cellClassName?.(row)
                      )}
                    >
                      {col.render(row)}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between border-t border-border-soft bg-muted/50 px-4 py-2.5">
          <p className="font-mono text-[11px] tracking-wide text-muted-foreground">
            {page * pageSize + 1}–{Math.min((page + 1) * pageSize, sorted.length)} of {sorted.length}
          </p>
          <div className="flex items-center gap-1.5">
            <button
              className="rounded-[var(--r-pill)] border border-border px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-teal hover:text-foreground disabled:opacity-40 disabled:hover:border-border disabled:hover:text-muted-foreground"
              disabled={page === 0}
              onClick={() => setPage(page - 1)}
            >
              Prev
            </button>
            <button
              className="rounded-[var(--r-pill)] border border-border px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-teal hover:text-foreground disabled:opacity-40 disabled:hover:border-border disabled:hover:text-muted-foreground"
              disabled={page >= totalPages - 1}
              onClick={() => setPage(page + 1)}
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
