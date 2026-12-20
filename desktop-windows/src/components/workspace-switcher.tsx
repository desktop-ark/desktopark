import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Building2, Check, ChevronsUpDown } from "lucide-react";
import { useWorkspaces } from "@/hooks/use-workspaces";
import { loadActiveWorkspace, saveActiveWorkspace } from "@/lib/storage";
import { cn } from "@/lib/utils";

/**
 * Header dropdown to switch the active workspace. The choice is persisted and
 * sent as `X-Workspace-Id` on every API call (lib/api.ts), so pools, desktops,
 * relays and connect all operate in the chosen workspace. The server re-validates
 * membership per request. Renders nothing for single-workspace users.
 */
export function WorkspaceSwitcher() {
  const { data: workspaces } = useWorkspaces();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string>(() => loadActiveWorkspace() ?? "");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Adopt the saved choice once workspaces load, else default to the first so the
  // active workspace is deterministic and the header is always sent.
  useEffect(() => {
    if (!workspaces || workspaces.length === 0) return;
    const saved = loadActiveWorkspace();
    if (saved && workspaces.some((w) => w.id === saved)) {
      setSelected(saved);
    } else {
      saveActiveWorkspace(workspaces[0].id);
      setSelected(workspaces[0].id);
    }
  }, [workspaces]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  if (!workspaces || workspaces.length < 2) return null;

  const current = workspaces.find((w) => w.id === selected) ?? workspaces[0];

  const pick = (id: string) => {
    setSelected(id);
    saveActiveWorkspace(id);
    setOpen(false);
    // Everything is workspace-scoped → drop all cached data so pools/desktops/
    // relays refetch in the newly selected workspace.
    qc.invalidateQueries();
  };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-2 rounded-[var(--r-md)] border border-border bg-card px-2.5 py-1.5 text-xs font-semibold text-foreground shadow-[var(--shadow-sm)] transition-colors hover:border-ocean/50"
      >
        <Building2 className="h-3.5 w-3.5 shrink-0 text-ocean" />
        <span className="max-w-[10rem] truncate">{current?.name}</span>
        <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </button>

      {open && (
        <div className="absolute right-0 z-30 mt-1.5 w-60 overflow-hidden rounded-[var(--r-md)] border border-border bg-card p-1 shadow-xl">
          <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            Switch workspace
          </p>
          {workspaces.map((w) => (
            <button
              key={w.id}
              type="button"
              onClick={() => pick(w.id)}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-[calc(var(--r-md)-3px)] px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted",
                w.id === current?.id ? "font-semibold text-foreground" : "text-muted-foreground"
              )}
            >
              <span className="min-w-0 truncate">{w.name}</span>
              {w.id === current?.id && <Check className="h-3.5 w-3.5 shrink-0 text-ocean" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
