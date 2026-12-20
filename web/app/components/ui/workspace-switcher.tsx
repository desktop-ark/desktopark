"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { Check, Loader2, Pencil, Plus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { validateWorkspaceName, sanitizeInput } from "@/lib/validation";
import {
  useWorkspaces,
  useSwitchWorkspace,
  useRenameWorkspace,
  type WorkspaceMembership,
} from "@/lib/hooks/use-workspaces";

interface WorkspaceSwitcherProps {
  /** Currently active workspace id (from session) — gets the checkmark. */
  currentWorkspaceId: string | null;
  /** Only fetch the list when the containing menu is open. */
  enabled?: boolean;
  /** Called after a successful switch (e.g. to close the menu). */
  onSwitched?: () => void;
  /** Called when the user clicks "New workspace" (opens the create dialog). */
  onCreateNew?: () => void;
}

/**
 * Workspace switcher list — designed to sit inside the header user dropdown.
 * Lists the user's active workspaces; the current one is checked, others switch
 * on click. Admins can rename a workspace inline via the pencil. Reusable.
 */
export function WorkspaceSwitcher({
  currentWorkspaceId,
  enabled = true,
  onSwitched,
  onCreateNew,
}: WorkspaceSwitcherProps) {
  const { data: workspaces, isLoading, isError } = useWorkspaces(enabled);
  const { switchWorkspace, switching } = useSwitchWorkspace();
  const rename = useRenameWorkspace();
  const { update } = useSession();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [editError, setEditError] = useState<string | null>(null);

  const handleSwitch = async (id: string) => {
    if (id === currentWorkspaceId || switching) return;
    await switchWorkspace(id);
    onSwitched?.();
  };

  const startEdit = (ws: WorkspaceMembership) => {
    setEditingId(ws.id);
    setDraftName(ws.name);
    setEditError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditError(null);
  };

  const saveEdit = async (ws: WorkspaceMembership) => {
    const cleaned = sanitizeInput(draftName);
    const validation = validateWorkspaceName(cleaned);
    if (!validation.valid) {
      setEditError(validation.error ?? "Invalid workspace name");
      return;
    }
    if (cleaned === ws.name) {
      cancelEdit();
      return;
    }
    try {
      await rename.mutateAsync({ workspaceId: ws.id, name: cleaned });
      // Keep session.workspaceName in sync when the active workspace is renamed.
      if (ws.id === currentWorkspaceId) {
        await update({});
      }
      cancelEdit();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : "Rename failed");
    }
  };

  return (
    <div className="px-2 py-2 border-b border-border">
      <p className="px-2 pb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
        Workspace
      </p>

      {isLoading && (
        <div className="flex items-center gap-2 px-2 py-2 text-sm text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading…
        </div>
      )}

      {isError && (
        <p className="px-2 py-2 text-sm text-muted-foreground">
          Couldn’t load workspaces.
        </p>
      )}

      {!isLoading && !isError && (workspaces?.length ?? 0) === 0 && (
        <p className="px-2 py-2 text-sm text-muted-foreground">No workspaces.</p>
      )}

      {/* Capped height + scroll so a long list never blows out the menu */}
      <div className="max-h-56 overflow-y-auto">
        {workspaces?.map((ws) => {
          const isCurrent = ws.id === currentWorkspaceId;
          const isSwitching = switching === ws.id;
          const isEditing = editingId === ws.id;

          if (isEditing) {
            return (
              <div key={ws.id} className="px-2 py-1.5">
                <div className="flex items-center gap-1">
                  <input
                    autoFocus
                    value={draftName}
                    onChange={(e) => {
                      setDraftName(e.target.value);
                      if (editError) setEditError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") saveEdit(ws);
                      if (e.key === "Escape") cancelEdit();
                    }}
                    maxLength={100}
                    disabled={rename.isPending}
                    className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-teal/50 focus:border-teal"
                  />
                  <button
                    onClick={() => saveEdit(ws)}
                    disabled={rename.isPending || !draftName.trim()}
                    title="Save"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-teal hover:bg-muted disabled:opacity-50"
                  >
                    {rename.isPending ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Check className="h-4 w-4" />
                    )}
                  </button>
                  <button
                    onClick={cancelEdit}
                    disabled={rename.isPending}
                    title="Cancel"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted disabled:opacity-50"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                {editError && (
                  <p className="mt-1 px-0.5 text-xs text-red-500">{editError}</p>
                )}
              </div>
            );
          }

          return (
            <div
              key={ws.id}
              className={cn(
                "group flex items-center rounded-lg transition-colors",
                isCurrent ? "bg-muted/60" : "hover:bg-muted",
                switching && !isSwitching ? "opacity-50" : ""
              )}
            >
              <button
                onClick={() => handleSwitch(ws.id)}
                disabled={!!switching || isCurrent}
                className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-left text-sm"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-card-foreground">{ws.name}</span>
                  <span className="block truncate text-[10px] uppercase tracking-wider text-muted-foreground">
                    {ws.role}
                  </span>
                </span>
                {isSwitching ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
                ) : isCurrent ? (
                  <Check className="h-4 w-4 shrink-0 text-teal" />
                ) : null}
              </button>

              {ws.role === "admin" && !switching && (
                <button
                  onClick={() => startEdit(ws)}
                  title="Rename workspace"
                  className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground focus:opacity-100 group-hover:opacity-100"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          );
        })}
      </div>

      {onCreateNew && (
        <button
          onClick={onCreateNew}
          disabled={!!switching}
          className="mt-1 flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-card-foreground hover:bg-muted transition-colors disabled:opacity-50"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-dashed border-border text-muted-foreground">
            <Plus className="h-3.5 w-3.5" />
          </span>
          New workspace
        </button>
      )}
    </div>
  );
}
