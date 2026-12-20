"use client";

import { cn } from "@/lib/utils";

export interface StatusFilterOption {
  value: string;
  label: string;
  count: number;
}

interface StatusFilterProps {
  options: StatusFilterOption[];
  value: string;
  onChange: (value: string) => void;
}

/**
 * Horizontal segmented filter chips (All / Running / Provisioning / …) with a
 * live count badge per status. Purely presentational — filtering happens in the
 * parent so it stays in sync with whatever data set is passed in.
 */
export function StatusFilter({ options, value, onChange }: StatusFilterProps) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
              active
                ? "border-teal bg-teal/10 text-teal"
                : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
            )}
          >
            <span className="capitalize">{opt.label}</span>
            <span
              className={cn(
                "rounded-full px-1.5 text-[10px] font-semibold leading-4",
                active ? "bg-teal/20 text-teal" : "bg-muted text-muted-foreground"
              )}
            >
              {opt.count}
            </span>
          </button>
        );
      })}
    </div>
  );
}
