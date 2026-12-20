"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { validateOsUsername } from "@/lib/validation";
import {
  useVdiPoolMembers,
  useAddVdiPoolMember,
  useRemoveVdiPoolMember,
  type VdiPool,
} from "@/lib/hooks/use-vdi-pools";

/**
 * Manage which WINDOWS ACCOUNTS are entitled to claim a desktop from a VDI pool.
 * Wired to GET/POST/DELETE /api/pools/:id/members (admin-gated server-side).
 *
 * Access is granted to the Windows sign-in name, not the app login — those are
 * unrelated identities. `jdoe`, `CORP\jdoe` and `jdoe@corp.com` all normalize to
 * the same grant server-side.
 */
export function VdiPoolAccessDialog({
  open,
  onOpenChange,
  pool,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pool: VdiPool | null;
}) {
  const { data: members, isLoading } = useVdiPoolMembers(
    open && pool ? pool.id : null
  );
  const addMember = useAddVdiPoolMember();
  const removeMember = useRemoveVdiPoolMember();

  const [username, setUsername] = useState("");
  const [error, setError] = useState<string | null>(null);

  if (!open || !pool) return null;

  const close = () => {
    setUsername("");
    setError(null);
    onOpenChange(false);
  };

  const handleAdd = () => {
    setError(null);
    const check = validateOsUsername(username);
    if (!check.valid) {
      setError(check.error ?? "Invalid Windows username");
      return;
    }
    addMember.mutate(
      { poolId: pool.id, username: username.trim() },
      {
        onSuccess: () => setUsername(""),
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to add user"),
      }
    );
  };

  const handleRemove = (osUsername: string) => {
    setError(null);
    removeMember.mutate(
      { poolId: pool.id, username: osUsername },
      {
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to remove user"),
      }
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-lg mx-4 max-h-[85vh] overflow-y-auto">
        <h3 className="text-lg font-semibold text-card-foreground">
          Manage access
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Windows accounts entitled to claim a desktop from{" "}
          <span className="font-medium text-foreground">{pool.name}</span>.
        </p>

        {/* Add by Windows sign-in name (sAMAccountName) */}
        <div className="mt-4 flex gap-2">
          <input
            type="text"
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="flex-1 rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            placeholder="Windows username (e.g. jdoe)"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleAdd();
            }}
            maxLength={64}
          />
          <button
            className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
            disabled={!username.trim() || addMember.isPending}
            onClick={handleAdd}
          >
            {addMember.isPending ? "Adding..." : "Add"}
          </button>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/5 p-2">
            <p className="text-xs text-red-600 dark:text-red-400 break-all">
              {error}
            </p>
          </div>
        )}

        {/* Current members — capped height + scroll */}
        <div className="mt-4 max-h-64 overflow-y-auto rounded-lg border border-border divide-y divide-border">
          {isLoading ? (
            <p className="p-3 text-sm text-muted-foreground">Loading…</p>
          ) : !members || members.length === 0 ? (
            <p className="p-3 text-sm text-muted-foreground">
              No users yet — add one above.
            </p>
          ) : (
            members.map((m) => (
              <div
                key={m.osUsername}
                className="flex items-center justify-between px-3 py-2"
              >
                <span className="text-sm text-foreground truncate">
                  {m.osUsername}
                </span>
                <button
                  className="rounded p-1 text-muted-foreground hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors disabled:opacity-50"
                  title="Remove access"
                  onClick={() => handleRemove(m.osUsername)}
                  disabled={removeMember.isPending}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            ))
          )}
        </div>

        <div className="mt-6 flex items-center justify-end">
          <button
            className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
            onClick={close}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
