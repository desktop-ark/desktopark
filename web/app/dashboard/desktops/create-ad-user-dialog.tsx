"use client";

import { useState } from "react";
import { useVdiPools } from "@/lib/hooks/use-vdi-pools";
import { useCreateAdUser, type CreateAdUserInput } from "@/lib/hooks/use-ad-users";
import {
  validateSamAccountName,
  validateAdDisplayName,
  validateInitialPassword,
  AD_FIELD_LIMITS,
} from "@/lib/validation";

/**
 * Create a domain (AD) user that can sign into VDI desktops. One admin-gated call
 * mints the account, entitles it to the selected pools, AND seeds membership in each
 * pool's AD grant group (the group a GPO maps to the desktops' local Remote Desktop
 * Users) — so the user can both CLAIM and LOG IN. Fire-and-forget: the agent does the
 * AD work async; watch the user's status go provisioning → provisioned.
 *
 * The initial password is admin-supplied and NEVER stored or logged (redacted from the
 * job payload on completion). "Must change at next logon" defaults OFF — forcing it can
 * trip the seamless first connect through the relay.
 */
export function CreateAdUserDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: pools = [] } = useVdiPools(open);
  const createUser = useCreateAdUser();

  const [form, setForm] = useState<CreateAdUserInput>({
    sam: "",
    displayName: "",
    password: "",
    mustChangePassword: false,
    poolIds: [],
  });
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const set = <K extends keyof CreateAdUserInput>(key: K, value: CreateAdUserInput[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const togglePool = (id: string) =>
    setForm((f) => ({
      ...f,
      poolIds: f.poolIds.includes(id)
        ? f.poolIds.filter((p) => p !== id)
        : [...f.poolIds, id],
    }));

  const close = () => {
    setError(null);
    setForm({ sam: "", displayName: "", password: "", mustChangePassword: false, poolIds: [] });
    onOpenChange(false);
  };

  const handleSubmit = () => {
    setError(null);
    const samCheck = validateSamAccountName(form.sam);
    if (!samCheck.valid) return setError(samCheck.error ?? "Invalid login name");
    const nameCheck = validateAdDisplayName(form.displayName);
    if (!nameCheck.valid) return setError(nameCheck.error ?? "Invalid display name");
    const pwCheck = validateInitialPassword(form.password);
    if (!pwCheck.valid) return setError(pwCheck.error ?? "Invalid password");
    if (form.poolIds.length === 0) return setError("Select at least one pool");

    createUser.mutate(
      { ...form, sam: form.sam.trim(), displayName: form.displayName.trim() },
      {
        onSuccess: close,
        onError: (e: unknown) =>
          setError(e instanceof Error ? e.message : "Failed to create user"),
      }
    );
  };

  const inputCls =
    "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring";
  const labelCls = "text-xs font-medium text-muted-foreground";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/60" onClick={close} />
      <div className="relative z-10 mx-4 max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-lg">
        <h3 className="text-lg font-semibold text-card-foreground">New desktop user</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Creates the AD account, grants pool access, and adds it to each pool&apos;s
          sign-in group. The agent provisions it in the background.
        </p>

        <div className="mt-4 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Login name (sAMAccountName)</label>
              <input
                autoFocus
                className={inputCls}
                placeholder="jsmith"
                value={form.sam}
                onChange={(e) => set("sam", e.target.value)}
                maxLength={AD_FIELD_LIMITS.sam}
              />
            </div>
            <div>
              <label className={labelCls}>Display name</label>
              <input
                className={inputCls}
                placeholder="Jane Smith"
                value={form.displayName}
                onChange={(e) => set("displayName", e.target.value)}
                maxLength={AD_FIELD_LIMITS.displayName}
              />
            </div>
          </div>

          <div>
            <label className={labelCls}>Initial password</label>
            <div className="flex gap-2">
              <input
                type={showPw ? "text" : "password"}
                className={inputCls}
                placeholder={`At least ${AD_FIELD_LIMITS.passwordMin} characters`}
                value={form.password}
                onChange={(e) => set("password", e.target.value)}
                maxLength={AD_FIELD_LIMITS.passwordMax}
                autoComplete="new-password"
              />
              <button
                type="button"
                className="rounded-lg border border-border bg-background px-3 text-xs font-medium text-muted-foreground hover:bg-muted"
                onClick={() => setShowPw((v) => !v)}
              >
                {showPw ? "Hide" : "Show"}
              </button>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Must satisfy your AD complexity policy. Never stored — redacted after provisioning.
            </p>
          </div>

          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              checked={form.mustChangePassword}
              onChange={(e) => set("mustChangePassword", e.target.checked)}
            />
            Require password change at next logon
            <span className="text-xs text-muted-foreground">
              (leave off for seamless first connect)
            </span>
          </label>

          <div>
            <label className={labelCls}>Grant access to pools</label>
            {pools.length === 0 ? (
              <p className="py-2 text-sm text-amber-600 dark:text-amber-400">
                No pools yet — create a pool (with a provisioned sign-in group) first.
              </p>
            ) : (
              <div className="mt-1 max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border p-2">
                {pools.map((p) => (
                  <label
                    key={p.id}
                    className="flex items-center gap-2 rounded-md px-2 py-1 text-sm text-foreground hover:bg-muted"
                  >
                    <input
                      type="checkbox"
                      checked={form.poolIds.includes(p.id)}
                      onChange={() => togglePool(p.id)}
                    />
                    <span className="font-medium">{p.name}</span>
                    <span className="text-xs text-muted-foreground">
                      {p.assignmentModel}
                    </span>
                  </label>
                ))}
              </div>
            )}
            <p className="mt-1 text-xs text-muted-foreground">
              A pool must have its AD sign-in group provisioned, or creation is rejected.
            </p>
          </div>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-500/30 bg-red-500/5 p-2">
            <p className="break-all text-xs text-red-600 dark:text-red-400">{error}</p>
          </div>
        )}

        <div className="mt-6 flex items-center justify-end gap-2">
          <button
            className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted"
            onClick={close}
          >
            Cancel
          </button>
          <button
            className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-teal/90 disabled:opacity-50"
            disabled={createUser.isPending || pools.length === 0}
            onClick={handleSubmit}
          >
            {createUser.isPending ? "Creating…" : "Create user"}
          </button>
        </div>
      </div>
    </div>
  );
}
