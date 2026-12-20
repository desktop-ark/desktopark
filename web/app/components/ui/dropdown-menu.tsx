"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";

export interface DropdownMenuItem {
  label: string;
  icon?: React.ReactNode;
  onSelect: () => void;
  destructive?: boolean;
}

interface DropdownMenuProps {
  items: DropdownMenuItem[];
  /** Which trigger edge the menu aligns to. Default "right". */
  align?: "left" | "right";
  ariaLabel?: string;
}

const MENU_WIDTH = 192; // matches w-48
const VIEWPORT_MARGIN = 8;

/**
 * Kebab-trigger dropdown that renders its menu in a portal on document.body
 * with fixed positioning anchored to the trigger. This deliberately escapes
 * any ancestor `overflow` (e.g. a scrollable DataTable) so the menu is never
 * clipped. Closes on outside click, scroll, resize, or Escape.
 */
export function DropdownMenu({ items, align = "right", ariaLabel = "Open menu" }: DropdownMenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);

  const place = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const left =
      align === "right"
        ? Math.max(VIEWPORT_MARGIN, rect.right - MENU_WIDTH)
        : Math.min(rect.left, window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN);
    // Flip above the trigger when there isn't room below.
    const estHeight = items.length * 40 + 8;
    const openUp = rect.bottom + estHeight > window.innerHeight && rect.top > estHeight;
    const top = openUp ? rect.top - estHeight - 4 : rect.bottom + 4;
    setCoords({ top, left });
  }, [align, items.length]);

  const toggle = useCallback(() => {
    if (!open) place();
    setOpen((o) => !o);
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    // capture=true so scrolling any ancestor (the table) closes it too
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted transition-colors"
        onClick={toggle}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>

      {open &&
        coords &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
            <div
              className="fixed z-50 w-48 rounded-lg border border-border bg-card shadow-lg py-1"
              style={{ top: coords.top, left: coords.left }}
              role="menu"
            >
              {items.map((item, i) => (
                <button
                  key={i}
                  type="button"
                  role="menuitem"
                  className={cn(
                    "flex w-full items-center gap-2 px-3 py-2 text-sm transition-colors hover:bg-muted",
                    item.destructive ? "text-red-500" : "text-card-foreground"
                  )}
                  onClick={() => {
                    setOpen(false);
                    item.onSelect();
                  }}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </div>
          </>,
          document.body
        )}
    </>
  );
}
