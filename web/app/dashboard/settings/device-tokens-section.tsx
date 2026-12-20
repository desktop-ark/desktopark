"use client";

import { useState } from "react";
import { Plus, Trash2, MonitorSmartphone, ShieldAlert } from "lucide-react";
import { Modal, Field, CopyBox, formatDate } from "@/app/components/ui/admin-modal";
import { DESKTOP_TOKEN_LIMITS } from "@/lib/desktop-token-limits";
import {
  useDeviceTokens,
  useCreateDeviceToken,
  useRevokeDeviceToken,
  type DeviceToken,
} from "./use-device-tokens";

/**
 * Show the authenticator-code field only when the server actually checks it.
 * A code box the API ignores is worse than no box — it reads as protection that
 * isn't there. One flag drives both sides.
 */
const MFA_REQUIRED = DESKTOP_TOKEN_LIMITS.REQUIRE_MFA_STEP_UP;

/**
 * Device (appliance) token management — Settings -> Connection, admin only.
 *
 * One row per FLEET, not per thin client: the token is deployed as a single
 * value in a UMS profile, so every IGEL shares it. These tokens do not expire,
 * so this table IS the lifecycle — mint once, push via UMS, revoke to cut the
 * fleet off. Every mint and revoke asks for a TOTP code on top of the admin
 * session (enforced again server-side).
 */
export function DeviceTokensSection() {
  const { data, isLoading, error } = useDeviceTokens();
  const createToken = useCreateDeviceToken();
  const revokeToken = useRevokeDeviceToken();

  const [showAdd, setShowAdd] = useState(false);
  const [label, setLabel] = useState("");
  const [addCode, setAddCode] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [minted, setMinted] = useState<string | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<DeviceToken | null>(null);
  const [revokeCode, setRevokeCode] = useState("");
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const tokens = data?.tokens ?? [];
  const atCap =
    tokens.length >= (data?.max ?? DESKTOP_TOKEN_LIMITS.MAX_ACTIVE_DEVICE_TOKENS_PER_WORKSPACE);

  const openAdd = () => {
    setLabel("");
    setAddCode("");
    setAddError(null);
    setMinted(null);
    setShowAdd(true);
  };

  const closeAdd = () => {
    setShowAdd(false);
    setMinted(null);
    setAddCode("");
  };

  const submitAdd = () => {
    const name = label.trim();
    if (name.length < DESKTOP_TOKEN_LIMITS.DEVICE_LABEL_MIN_LENGTH) {
      return setAddError(
        `Device name must be at least ${DESKTOP_TOKEN_LIMITS.DEVICE_LABEL_MIN_LENGTH} characters`
      );
    }
    if (MFA_REQUIRED && !/^\d{6}$/.test(addCode.trim())) {
      return setAddError("Enter the 6-digit code from your authenticator app");
    }
    setAddError(null);
    createToken.mutate(
      { deviceLabel: name, totpCode: addCode.trim() },
      {
        onSuccess: (res) => setMinted(res.token),
        onError: (e) => setAddError((e as Error).message),
      }
    );
  };

  const submitRevoke = () => {
    if (!revokeTarget) return;
    if (MFA_REQUIRED && !/^\d{6}$/.test(revokeCode.trim())) {
      return setRevokeError("Enter the 6-digit code from your authenticator app");
    }
    setRevokeError(null);
    revokeToken.mutate(
      { id: revokeTarget.id, totpCode: revokeCode.trim() },
      {
        onSuccess: () => {
          setRevokeTarget(null);
          setRevokeCode("");
        },
        onError: (e) => setRevokeError((e as Error).message),
      }
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <MonitorSmartphone className="h-4 w-4 text-teal" />
            Device tokens
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            One token per thin-client fleet, deployed through UMS. Never expires — revoke to cut
            the fleet off.
          </p>
        </div>
        <button
          className="flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
          onClick={openAdd}
          disabled={atCap}
          title={atCap ? "Token limit reached — revoke one first" : undefined}
        >
          <Plus className="h-3.5 w-3.5" />
          Add token
        </button>
      </div>

      {isLoading ? (
        <div className="h-32 rounded-xl border border-border bg-card animate-pulse" />
      ) : error ? (
        <p className="text-sm text-red-600 dark:text-red-400">Couldn&apos;t load devices.</p>
      ) : tokens.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
          No device tokens yet. Add one to give your thin-client fleet relay access.
        </div>
      ) : (
        <div className="max-h-[420px] overflow-auto rounded-xl border border-border bg-card">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-muted/60 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Token</th>
                <th className="px-3 py-2 text-left font-medium">Added</th>
                <th className="px-3 py-2 text-left font-medium">Added by</th>
                <th className="px-3 py-2 text-left font-medium">Last used</th>
                <th className="px-3 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id} className="border-t border-border">
                  <td className="px-3 py-2 font-medium text-foreground">{t.deviceLabel}</td>
                  <td className="px-3 py-2 text-muted-foreground">{formatDate(t.createdAt)}</td>
                  <td className="px-3 py-2 text-muted-foreground">{t.createdBy ?? "—"}</td>
                  <td className="px-3 py-2 text-muted-foreground">
                    {t.lastUsedAt ? formatDate(t.lastUsedAt) : "Never"}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center justify-end gap-1">
                      <button
                        className="rounded-md p-1.5 text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
                        onClick={() => {
                          setRevokeTarget(t);
                          setRevokeCode("");
                          setRevokeError(null);
                        }}
                        title="Revoke"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Add device / show minted token */}
      {showAdd && (
        <Modal onClose={closeAdd}>
          {minted ? (
            <>
              <h3 className="text-lg font-semibold text-card-foreground">Token created</h3>
              <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  This is the only time this token is shown. Copy it into your UMS profile now — we
                  store only a hash and cannot show it again.
                </span>
              </div>

              <p className="mt-4 mb-1 text-xs font-medium text-muted-foreground">
                Push this line to conn.env on every device in the fleet
              </p>
              <CopyBox value={`export DESKTOPARK_DEVICE_TOKEN="${minted}"`} />

              <div className="mt-5 flex items-center justify-end">
                <button
                  className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors"
                  onClick={closeAdd}
                >
                  Done
                </button>
              </div>
            </>
          ) : (
            <>
              <h3 className="text-lg font-semibold text-card-foreground">Add device token</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Names the fleet in the audit log. This token does not expire.
              </p>

              <div className="mt-4 space-y-3">
                <Field label="Token name">
                  <input
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                    placeholder="igel-fleet"
                    maxLength={DESKTOP_TOKEN_LIMITS.DEVICE_LABEL_MAX_LENGTH}
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </Field>
                {MFA_REQUIRED && (
                  <Field label="Authenticator code">
                    <input
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-ring"
                      placeholder="123456"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={addCode}
                      onChange={(e) => setAddCode(e.target.value.replace(/\D/g, ""))}
                    />
                  </Field>
                )}
                {addError && <p className="text-sm text-red-600 dark:text-red-400">{addError}</p>}
              </div>

              <div className="mt-5 flex items-center justify-end gap-3">
                <button
                  className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
                  onClick={closeAdd}
                >
                  Cancel
                </button>
                <button
                  className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
                  disabled={createToken.isPending}
                  onClick={submitAdd}
                >
                  {createToken.isPending ? "Adding…" : "Add token"}
                </button>
              </div>
            </>
          )}
        </Modal>
      )}

      {/* Revoke — needs its own TOTP, so not the shared ConfirmDialog */}
      {revokeTarget && (
        <Modal onClose={() => setRevokeTarget(null)}>
          <h3 className="text-lg font-semibold text-card-foreground">Revoke device token</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Every thin client using{" "}
            <span className="font-medium text-foreground">{revokeTarget.deviceLabel}</span> loses
            relay access immediately, and the fleet needs a new token pushed through UMS to come
            back. Sessions already open are not cut off.
          </p>

          <div className="mt-4">
            {MFA_REQUIRED && (
              <Field label="Authenticator code">
                <input
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm font-mono tracking-widest focus:outline-none focus:ring-2 focus:ring-ring"
                  placeholder="123456"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={revokeCode}
                  onChange={(e) => setRevokeCode(e.target.value.replace(/\D/g, ""))}
                />
              </Field>
            )}
            {revokeError && (
              <p className="mt-2 text-sm text-red-600 dark:text-red-400">{revokeError}</p>
            )}
          </div>

          <div className="mt-5 flex items-center justify-end gap-3">
            <button
              className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
              onClick={() => setRevokeTarget(null)}
            >
              Cancel
            </button>
            <button
              className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-600/90 transition-colors disabled:opacity-50"
              disabled={revokeToken.isPending}
              onClick={submitRevoke}
            >
              {revokeToken.isPending ? "Revoking…" : "Revoke"}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
