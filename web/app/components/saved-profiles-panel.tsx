"use client";

import { Plus, Trash2, Save } from "lucide-react";

// ============================================================================
// SavedProfilesPanel — the "Saved Profiles" side panel, shared by the Quick
// Connect page and the dashboard ConnectDialog so both look/behave identically.
// Purely presentational: the parent owns the machines + all the handlers.
// Header "New" and footer "Save" are opt-in (omit the handler to hide them),
// so a read-only or save-capable host both reuse the exact same panel.
// ============================================================================

/** Minimal shape the panel needs to render + hand a profile back. Both Quick
 *  Connect's host-based `SavedMachine` and the dialog's host-less credential
 *  profile satisfy it, so ONE panel serves both surfaces. */
export interface ProfileLike {
  id: string;
  alias: string;
  protocol: "rdp" | "vnc";
  host?: string;
  rdpUsername?: string;
  vncUsername?: string;
}

/** Quick Connect's host-based saved machine (direct IP + creds). Unchanged. */
export interface SavedMachine {
  id: string;
  alias: string;
  protocol: "rdp" | "vnc";
  host: string;
  vncUsername: string;
  rdpUsername: string;
  rdpDomain: string;
  decodeMode?: "server" | "client" | "wasm";
  enableProgressive?: boolean;
}

export function SavedProfilesPanel<T extends ProfileLike>({
  machines,
  selectedId,
  onLoad,
  onDelete,
  onNew,
  onSave,
  canSave = true,
  saveLabel,
  className,
}: {
  machines: T[];
  selectedId: string;
  onLoad: (m: T) => void;
  onDelete: (id: string) => void;
  /** Header "New" button — omit to hide. */
  onNew?: () => void;
  /** Footer "Save" button — omit to hide. */
  onSave?: () => void;
  canSave?: boolean;
  saveLabel?: string;
  className?: string;
}) {
  return (
    <aside
      className={`ark-card flex w-full shrink-0 flex-col overflow-hidden border border-border bg-card shadow-[var(--shadow-lg)] md:w-64 ${className ?? ""}`}
    >
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h3 className="font-display text-sm font-bold text-card-foreground">Saved Profiles</h3>
        {onNew && (
          <button
            type="button"
            onClick={onNew}
            className="ark-btn ark-btn--ghost ark-btn--sm"
            title="Start a new profile"
          >
            <Plus className="h-3.5 w-3.5" /> New
          </button>
        )}
      </div>

      <div className="max-h-[320px] min-h-[140px] flex-1 overflow-y-auto p-2">
        {machines.length === 0 ? (
          <p className="px-3 py-10 text-center text-xs text-muted-foreground">
            No saved profiles yet. Fill in the form, then hit “Save profile”.
          </p>
        ) : (
          <ul className="space-y-1">
            {machines.map((m) => {
              const sub = m.host || m.rdpUsername || m.vncUsername || "";
              return (
                <li key={m.id}>
                  <div
                    className={`group flex items-center justify-between rounded-lg px-3 py-2 transition-colors ${
                      selectedId === m.id ? "bg-ocean/10" : "hover:bg-secondary"
                    }`}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => onLoad(m)}
                    >
                      <span className="block truncate text-sm font-semibold text-card-foreground">
                        {m.alias}
                      </span>
                      <span className="block truncate font-mono text-xs text-muted-foreground">
                        {sub ? `${sub} · ` : ""}
                        {m.protocol.toUpperCase()}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="ml-2 shrink-0 p-1 text-muted-foreground opacity-0 transition-opacity hover:text-destructive group-hover:opacity-100"
                      onClick={() => onDelete(m.id)}
                      title="Remove"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {onSave && (
        <div className="border-t border-border p-3">
          <button
            type="button"
            onClick={onSave}
            disabled={!canSave}
            className="ark-btn ark-btn--secondary ark-btn--sm w-full justify-center"
          >
            <Save className="h-3.5 w-3.5" /> {saveLabel ?? "Save profile"}
          </button>
          <p className="mt-2 text-center text-[11px] text-muted-foreground">
            Passwords are never saved.
          </p>
        </div>
      )}
    </aside>
  );
}
