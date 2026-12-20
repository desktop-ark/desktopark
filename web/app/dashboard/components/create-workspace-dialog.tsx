"use client";

import { useState, useCallback } from "react";
import { useSession } from "next-auth/react";
import { useCreateWorkspace } from "@/lib/hooks/use-workspace";
import { validateWorkspaceName, sanitizeInput } from "@/lib/validation";
import { Loader2 } from "lucide-react";

interface CreatedWorkspace {
  id: string;
  slug: string;
  dbIdentifier: string;
  name: string;
}

interface CreateWorkspaceDialogProps {
  /** Allow closing via backdrop/Cancel (default false — used for forced onboarding). */
  dismissable?: boolean;
  /** Called when the user dismisses the dialog. */
  onClose?: () => void;
  /**
   * Called after the workspace is created. When provided, this REPLACES the
   * default onboarding behavior (session refresh) — the caller decides what
   * happens next (e.g. switch into the new workspace).
   */
  onCreated?: (ws: CreatedWorkspace) => void | Promise<void>;
  /** Override heading/subtext for non-onboarding contexts. */
  title?: string;
  description?: string;
}

/**
 * Create-workspace dialog. Two modes:
 *  - Onboarding (default): non-dismissable, refreshes the session so the new
 *    (and only) workspace becomes active.
 *  - Additional workspace: pass `dismissable` + `onCreated` to create a second
 *    workspace from the switcher and switch into it.
 */
export function CreateWorkspaceDialog({
  dismissable = false,
  onClose,
  onCreated,
  title = "Create your workspace",
  description = "A workspace is where you and your team manage desktops. Give it a name to get started.",
}: CreateWorkspaceDialogProps = {}) {
  const { update } = useSession();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const createWorkspace = useCreateWorkspace();

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setError(null);

      const cleaned = sanitizeInput(name);
      const validation = validateWorkspaceName(cleaned);
      if (!validation.valid) {
        setError(validation.error ?? "Invalid workspace name");
        return;
      }

      try {
        const ws = await createWorkspace.mutateAsync(cleaned);
        if (onCreated) {
          // Caller drives what happens next (e.g. switch into the new workspace).
          await onCreated(ws);
        } else {
          // Onboarding: force JWT callback with trigger="update" (no-arg update() only GETs the session)
          await update({ workspaceCreated: true });
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to create workspace");
      }
    },
    [name, createWorkspace, update, onCreated]
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop — click closes only when dismissable */}
      <div
        className="fixed inset-0 bg-black/60"
        onClick={dismissable && !createWorkspace.isPending ? onClose : undefined}
      />

      {/* Dialog */}
      <div className="relative z-10 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg mx-4">
        <h3 className="text-lg font-semibold text-card-foreground">
          {title}
        </h3>
        <p className="mt-2 text-sm text-muted-foreground">
          {description}
        </p>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label
              htmlFor="workspace-name"
              className="block text-sm font-medium text-card-foreground mb-1.5"
            >
              Workspace name
            </label>
            <input
              id="workspace-name"
              type="text"
              autoFocus
              placeholder="e.g. Acme Corp"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              maxLength={100}
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-teal/50 focus:border-teal"
              disabled={createWorkspace.isPending}
            />
            {error && (
              <p className="mt-1.5 text-sm text-red-500">{error}</p>
            )}
          </div>

          <div className="flex justify-end gap-2">
            {dismissable && (
              <button
                type="button"
                onClick={onClose}
                disabled={createWorkspace.isPending}
                className="inline-flex items-center rounded-lg border border-border px-4 py-2 text-sm font-medium text-card-foreground hover:bg-muted transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
            )}
            <button
              type="submit"
              disabled={createWorkspace.isPending || !name.trim()}
              className="inline-flex items-center gap-2 rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {createWorkspace.isPending && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              {createWorkspace.isPending ? "Creating..." : "Create workspace"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
