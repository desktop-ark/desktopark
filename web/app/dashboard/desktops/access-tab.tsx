"use client";

import { useMemo, useState } from "react";
import {
  RefreshCw,
  X,
  Plus,
  ShieldCheck,
  ShieldOff,
  ShieldAlert,
  Lock,
  LockOpen,
  RotateCcw,
  AlertTriangle,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "../components/page-header";
import { EmptyState } from "../components/empty-state";
import { DataTable, type Column } from "../components/data-table";
import { ConfirmDialog } from "../components/confirm-dialog";
import { validateOsUsername } from "@/lib/validation";
import {
  useWorkspaceAccess,
  useVdiPools,
  useAddVdiPoolMember,
  useRemoveVdiPoolMember,
  useResetPoolMfa,
  useUnlockPoolMfa,
  vdiPoolKeys,
  type AccessUser,
} from "@/lib/hooks/use-vdi-pools";

/** Short absolute date — enrollment timestamps are audit data, not "3 hours ago". */
function formatWhen(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "unknown" : d.toLocaleDateString();
}

/**
 * Access tab — the workspace-wide "who can claim a desktop" view. One row per
 * person, showing TWO layers keyed on the same identity:
 *   1. entitlement (vdi_pool_members) — chips for the pools they may claim from
 *   2. authenticator (vdi_pool_user_mfa) — ADMINS ONLY; whether they've proven
 *      who they are from a shared thin client, plus reset/unlock recovery
 *
 * Layer 2 is admin-gated at the SERVER: pool MFA is self-enrolled on first use
 * (TOFU), so "this entitled username hasn't enrolled yet" is precisely the hint
 * needed to squat an enrollment. Members get `mfa: null` + `mfaVisible: false`
 * and the columns never mount. There is no admin "enroll" action by design —
 * the user scans the QR the lease hands them, so nobody else holds the secret.
 *
 * IDENTITY here is the WINDOWS sign-in name (os_username), NOT the app's OAuth email:
 * the broker checks it at connect time against what the user typed in the connect form.
 *
 * NOTE (AD): this tab used to also create AD accounts and bind pools to AD grant
 * groups. There is no Active Directory integration in the environment yet, so that
 * surface is DELIBERATELY not mounted here — we only track usernames, their pools, and
 * (from the agent snapshot) who is signed into what. The server routes + lib functions
 * for AD still exist and are untouched; nothing in the UI reaches them. Re-mount
 * create-ad-user-dialog.tsx + use-ad-users.ts when AD actually lands.
 *
 * Reads aggregate endpoints (no N+1); writes reuse the admin-gated mutations.
 * Hyper-V only (pools are Hyper-V).
 */

export function AccessTab({ enabled = true }: { enabled?: boolean }) {
  const qc = useQueryClient();
  const { data, isLoading, isFetching } = useWorkspaceAccess(enabled);
  const users = data?.users ?? [];
  // Server decides whether authenticator state is visible at all — the column
  // is hidden for non-admins because the data simply isn't in the response.
  const mfaVisible = data?.mfaVisible ?? false;
  const { data: pools = [] } = useVdiPools(enabled);
  const addMember = useAddVdiPoolMember();
  const removeMember = useRemoveVdiPoolMember();
  const resetMfa = useResetPoolMfa();
  const unlockMfa = useUnlockPoolMfa();

  const [username, setUsername] = useState("");
  const [poolId, setPoolId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState<AccessUser | null>(null);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: vdiPoolKeys.access() });
  };

  const handleAdd = () => {
    setError(null);
    const check = validateOsUsername(username);
    if (!check.valid) {
      setError(check.error ?? "Invalid Windows username");
      return;
    }
    if (!poolId) {
      setError("Pick a pool to grant access to");
      return;
    }
    addMember.mutate(
      { poolId, username: username.trim() },
      {
        onSuccess: () => setUsername(""),
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to add access"),
      }
    );
  };

  const handleRevoke = (osUsername: string, revokePoolId: string) => {
    setError(null);
    removeMember.mutate(
      { poolId: revokePoolId, username: osUsername },
      {
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to revoke access"),
      }
    );
  };

  const handleResetMfa = (osUsername: string) => {
    setError(null);
    resetMfa.mutate(osUsername, {
      onError: (e: unknown) =>
        setError(e instanceof Error ? e.message : "Failed to reset authenticator"),
    });
  };

  const handleUnlockMfa = (osUsername: string) => {
    setError(null);
    unlockMfa.mutate(osUsername, {
      onError: (e: unknown) =>
        setError(e instanceof Error ? e.message : "Failed to unlock authenticator"),
    });
  };

  const accessColumns: Column<AccessUser>[] = useMemo(
    () => [
      {
        key: "osUsername",
        header: "Windows user",
        sortable: true,
        render: (row) => (
          <div>
            <span className="font-medium text-foreground">{row.osUsername}</span>
            {row.orphanedMfa ? (
              <p className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-500">
                <AlertTriangle className="h-3 w-3 shrink-0" />
                Authenticator left over — no pool access
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {row.pools.length} pool{row.pools.length === 1 ? "" : "s"}
              </p>
            )}
          </div>
        ),
      },
      {
        key: "pools",
        header: "Entitled pools",
        render: (row) => (
          <div className="flex flex-wrap gap-1.5">
            {row.pools.map((p) => (
              <span
                key={p.poolId}
                className="inline-flex items-center gap-1 rounded-full bg-teal/10 px-2 py-0.5 text-xs font-medium text-teal"
              >
                {p.poolName}
                <button
                  type="button"
                  className="rounded-full p-0.5 text-teal/70 transition-colors hover:bg-red-500/10 hover:text-red-500 disabled:opacity-40"
                  title={`Revoke ${row.osUsername} from ${p.poolName}`}
                  onClick={() => handleRevoke(row.osUsername, p.poolId)}
                  disabled={removeMember.isPending}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ),
      },
      // Authenticator state is admin-only — the server omits it entirely for
      // members, so these columns simply never mount for them.
      ...(mfaVisible
        ? ([
            {
              key: "mfa",
              header: "Authenticator",
              render: (row) => {
                if (!row.mfa) {
                  return (
                    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      <ShieldOff className="h-3.5 w-3.5" />
                      Not enrolled
                    </span>
                  );
                }
                if (row.mfa.locked) {
                  return (
                    <div>
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-red-500/10 px-2 py-0.5 text-xs font-medium text-red-600 dark:text-red-400">
                        <Lock className="h-3 w-3" />
                        Locked out
                      </span>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {row.mfa.failedAttempts} failed attempts
                      </p>
                    </div>
                  );
                }
                if (row.mfa.status === "pending") {
                  return (
                    <div>
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-500">
                        <ShieldAlert className="h-3 w-3" />
                        Setup pending
                      </span>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Code sent, never confirmed
                      </p>
                    </div>
                  );
                }
                return (
                  <div>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-green-500/10 px-2 py-0.5 text-xs font-medium text-green-600 dark:text-green-400">
                      <ShieldCheck className="h-3 w-3" />
                      Enrolled
                    </span>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Last used {formatWhen(row.mfa.lastVerifiedAt)}
                    </p>
                  </div>
                );
              },
            },
            {
              key: "mfaActions",
              header: "",
              className: "w-px",
              render: (row) =>
                row.mfa ? (
                  <div className="flex items-center justify-end gap-1.5">
                    {row.mfa.locked && (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                        title={`Clear the lockout for ${row.osUsername} — keeps their authenticator`}
                        onClick={() => handleUnlockMfa(row.osUsername)}
                        disabled={unlockMfa.isPending}
                      >
                        <LockOpen className="h-3 w-3" />
                        Unlock
                      </button>
                    )}
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2 py-1 text-xs font-medium text-red-600 transition-colors hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400"
                      title={`Reset ${row.osUsername}'s authenticator — they re-scan a new code`}
                      onClick={() => setConfirmReset(row)}
                      disabled={resetMfa.isPending}
                    >
                      <RotateCcw className="h-3 w-3" />
                      Reset
                    </button>
                  </div>
                ) : null,
            },
          ] as Column<AccessUser>[])
        : []),
    ],
    // handleRevoke/removeMember are stable enough for our purposes; re-created each
    // render is fine (columns are cheap). Deps kept minimal on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [removeMember.isPending, mfaVisible, resetMfa.isPending, unlockMfa.isPending]
  );

  if (!enabled) {
    return (
      <EmptyState
        icon={ShieldCheck}
        title="Access management is Hyper-V only"
        description="This workspace's provider manages entitlements elsewhere."
      />
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Access"
        description={
          mfaVisible
            ? "Who can claim a desktop, and whether they've set up an authenticator"
            : "Who can claim a desktop, across every pool"
        }
        actions={
          <div className="flex items-center gap-2">
            {/* "New user" (AD account provisioning) is hidden until AD integration
                exists — see the note at the top of this file. */}
            <button
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-60"
              onClick={refresh}
              disabled={isFetching}
              title="Refresh access"
            >
              <RefreshCw className={isFetching ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
              Refresh
            </button>
          </div>
        }
      />

      {/* Grant access — Windows username + which pool. Both re-validated server-side. */}
      <div className="rounded-xl border border-border bg-card p-4">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Grant access
        </h3>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input
            type="text"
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
          <select
            className="rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring sm:w-56"
            value={poolId}
            onChange={(e) => setPoolId(e.target.value)}
          >
            <option value="">Select a pool…</option>
            {/* Disabled pools are unusable end-to-end (no provisioning, no lease),
                so they must not be entitle-able either. */}
            {pools
              .filter((p) => p.enabled)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
          <button
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal/90 disabled:opacity-50"
            disabled={!username.trim() || !poolId || addMember.isPending}
            onClick={handleAdd}
          >
            <Plus className="h-3.5 w-3.5" />
            {addMember.isPending ? "Adding…" : "Grant"}
          </button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Use the Windows sign-in name — <span className="font-medium">jdoe</span>,{" "}
          <span className="font-medium">CORP\jdoe</span> and{" "}
          <span className="font-medium">jdoe@corp.com</span> all mean the same account. This
          grants the right to claim a desktop from the pool; the account itself must already
          exist and be able to sign in.
        </p>
        {error && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/5 p-2">
            <p className="text-xs text-red-600 dark:text-red-400 break-all">{error}</p>
          </div>
        )}
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <span className="ark-spinner ark-spinner--lg" />
        </div>
      ) : users.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title="No access granted yet"
          description="Grant a Windows username access above to let them claim a desktop from a pool."
        />
      ) : (
        <div className="max-h-[60vh] overflow-y-auto">
          <DataTable
            columns={accessColumns}
            data={users}
            keyExtractor={(u) => u.osUsername}
            emptyMessage="No access granted"
          />
        </div>
      )}

      {/* Reset wipes the shared secret, so it is confirmed; unlock is reversible
          and fires immediately. */}
      <ConfirmDialog
        open={confirmReset !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmReset(null);
        }}
        title="Reset authenticator?"
        description={
          confirmReset
            ? `${confirmReset.osUsername} will be asked to scan a new setup code the next time they sign in from a thin client. Their current authenticator entry stops working immediately. Do this if their phone was lost or the enrollment looks wrong.`
            : ""
        }
        confirmLabel="Reset authenticator"
        variant="destructive"
        onConfirm={() => {
          if (confirmReset) handleResetMfa(confirmReset.osUsername);
          setConfirmReset(null);
        }}
      />
    </div>
  );
}
