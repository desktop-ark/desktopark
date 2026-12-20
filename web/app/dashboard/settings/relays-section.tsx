"use client";

import { useState } from "react";
import { Plus, Pencil, Trash2, Radio, Star } from "lucide-react";
import { ConfirmDialog } from "../components/confirm-dialog";
import { cn } from "@/lib/utils";
import { RELAY_LIMITS, validateTextField, validateWssBaseUrl, validateWssUrl } from "@/lib/validation";
import {
  useRelaysAdmin,
  useCreateRelay,
  useUpdateRelay,
  useDeleteRelay,
  type RelayAdmin,
} from "./use-relays";

interface FormState {
  id: string | null; // null = creating
  label: string;
  wssBaseUrl: string;
  region: string;
  priority: string;
  isDefault: boolean;
  enabled: boolean;
  guacUrl: string;
  bridgeUrl: string;
  tokenMode: "eddsa" | "legacy-hs256"; // chosen at creation only
}

const EMPTY_FORM: FormState = {
  id: null,
  label: "",
  wssBaseUrl: "",
  region: "",
  priority: "100",
  isDefault: false,
  enabled: true,
  guacUrl: "",
  bridgeUrl: "",
  tokenMode: "eddsa",
};

/**
 * Relay endpoint management (Settings -> Connection, admin only). Each row is
 * one DMZ relay the workspace can tunnel through (East / West / backup). The
 * native client's switcher pulls the ENABLED rows; the default is used when a
 * user hasn't picked one. All writes are workspace-scoped + soft-delete.
 */
export function RelaysSection() {
  const { data: relays, isLoading, error } = useRelaysAdmin();
  const createRelay = useCreateRelay();
  const updateRelay = useUpdateRelay();
  const deleteRelay = useDeleteRelay();

  const [form, setForm] = useState<FormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RelayAdmin | null>(null);
  const [upgradeTarget, setUpgradeTarget] = useState<RelayAdmin | null>(null);

  const openCreate = () => {
    setFormError(null);
    setForm({ ...EMPTY_FORM });
  };
  const openEdit = (r: RelayAdmin) => {
    setFormError(null);
    setForm({
      id: r.id,
      label: r.label,
      wssBaseUrl: r.wssBaseUrl,
      region: r.region ?? "",
      priority: String(r.priority),
      isDefault: r.isDefault,
      enabled: r.enabled,
      guacUrl: r.guacUrl ?? "",
      bridgeUrl: r.bridgeUrl ?? "",
      tokenMode: r.tokenMode,
    });
  };

  const submit = () => {
    if (!form) return;
    const labelCheck = validateTextField(form.label, "Label", RELAY_LIMITS.labelMaxLength);
    if (!labelCheck.valid) return setFormError(labelCheck.error ?? "Invalid label");
    const urlCheck = validateWssBaseUrl(form.wssBaseUrl);
    if (!urlCheck.valid) return setFormError(urlCheck.error ?? "Invalid URL");
    if (form.guacUrl.trim()) {
      const c = validateWssUrl(form.guacUrl, "Guacamole URL");
      if (!c.valid) return setFormError(c.error ?? "Invalid Guacamole URL");
    }
    if (form.bridgeUrl.trim()) {
      const c = validateWssUrl(form.bridgeUrl, "Bridge URL");
      if (!c.valid) return setFormError(c.error ?? "Invalid Bridge URL");
    }

    const payload = {
      label: form.label.trim(),
      wssBaseUrl: form.wssBaseUrl.trim(),
      region: form.region.trim() || null,
      priority: Number(form.priority) || 0,
      isDefault: form.isDefault,
      enabled: form.enabled,
      guacUrl: form.guacUrl.trim() || null,
      bridgeUrl: form.bridgeUrl.trim() || null,
    };

    const onDone = { onSuccess: () => setForm(null), onError: (e: unknown) => setFormError(String((e as Error).message)) };
    if (form.id) updateRelay.mutate({ id: form.id, ...payload }, onDone);
    else createRelay.mutate({ ...payload, tokenMode: form.tokenMode }, onDone);
  };

  const saving = createRelay.isPending || updateRelay.isPending;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <Radio className="h-4 w-4 text-teal" />
            Relay Endpoints
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            DMZ relays your desktops tunnel through. The client can switch between the enabled ones.
          </p>
        </div>
        <button
          className="flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
          onClick={openCreate}
        >
          <Plus className="h-3.5 w-3.5" />
          Add relay
        </button>
      </div>

      {isLoading ? (
        <div className="h-32 rounded-xl border border-border bg-card animate-pulse" />
      ) : error ? (
        <p className="text-sm text-red-600 dark:text-red-400">Couldn&apos;t load relays.</p>
      ) : !relays || relays.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
          No relays yet. Add one so your desktops have a tunnel path.
        </div>
      ) : (
        <div className="max-h-[420px] overflow-auto rounded-xl border border-border bg-card">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-muted/60 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Label</th>
                <th className="px-3 py-2 text-left font-medium">URL</th>
                <th className="px-3 py-2 text-left font-medium">Region</th>
                <th className="px-3 py-2 text-left font-medium">Priority</th>
                <th className="px-3 py-2 text-left font-medium">Keys</th>
                <th className="px-3 py-2 text-left font-medium">Enabled</th>
                <th className="px-3 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {relays.map((r) => (
                <tr key={r.id} className="border-t border-border">
                  <td className="px-3 py-2 font-medium text-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      {r.label}
                      {r.isDefault && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-teal/10 px-1.5 py-0.5 text-[10px] font-semibold text-teal">
                          <Star className="h-2.5 w-2.5 fill-current" /> Default
                        </span>
                      )}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs text-muted-foreground">{r.wssBaseUrl}</td>
                  <td className="px-3 py-2 text-muted-foreground">{r.region || "—"}</td>
                  <td className="px-3 py-2 text-muted-foreground">{r.priority}</td>
                  <td className="px-3 py-2">
                    {r.tokenMode === "eddsa" ? (
                      <span className="rounded-full bg-teal/10 px-2 py-0.5 text-[11px] font-medium text-teal">
                        Per-workspace
                      </span>
                    ) : (
                      <button
                        className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:hover:bg-amber-500/25 transition-colors"
                        onClick={() => setUpgradeTarget(r)}
                        title="Switch to per-workspace keys"
                      >
                        Legacy shared
                      </button>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <button
                      role="switch"
                      aria-checked={r.enabled}
                      onClick={() => updateRelay.mutate({ id: r.id, enabled: !r.enabled })}
                      className={cn(
                        "relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors",
                        r.enabled ? "bg-teal" : "bg-muted"
                      )}
                    >
                      <span
                        className={cn(
                          "pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm transition-transform",
                          r.enabled ? "translate-x-4" : "translate-x-0"
                        )}
                      />
                    </button>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center justify-end gap-1">
                      <button
                        className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                        onClick={() => openEdit(r)}
                        title="Edit"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        className="rounded-md p-1.5 text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
                        onClick={() => setDeleteTarget(r)}
                        title="Delete"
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

      {/* Create / edit dialog */}
      {form && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/60" onClick={() => setForm(null)} />
          <div className="relative z-10 mx-4 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg">
            <h3 className="text-lg font-semibold text-card-foreground">
              {form.id ? "Edit relay" : "Add relay"}
            </h3>

            <div className="mt-4 space-y-3">
              <Field label="Label">
                <input
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                  placeholder="East"
                  maxLength={RELAY_LIMITS.labelMaxLength}
                  value={form.label}
                  onChange={(e) => setForm({ ...form, label: e.target.value })}
                />
              </Field>
              <Field label="Relay URL (wss://)">
                <input
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-ring"
                  placeholder="wss://relay.example.com"
                  maxLength={RELAY_LIMITS.urlMaxLength}
                  value={form.wssBaseUrl}
                  onChange={(e) => setForm({ ...form, wssBaseUrl: e.target.value })}
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Region (optional)">
                  <input
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                    placeholder="ca-east"
                    maxLength={RELAY_LIMITS.regionMaxLength}
                    value={form.region}
                    onChange={(e) => setForm({ ...form, region: e.target.value })}
                  />
                </Field>
                <Field label="Priority (lower = preferred)">
                  <input
                    type="number"
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                    value={form.priority}
                    onChange={(e) => setForm({ ...form, priority: e.target.value })}
                  />
                </Field>
              </div>
              {!form.id && (
                <Field label="Token mode">
                  <select
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                    value={form.tokenMode}
                    onChange={(e) => setForm({ ...form, tokenMode: e.target.value === "legacy-hs256" ? "legacy-hs256" : "eddsa" })}
                  >
                    <option value="eddsa">Native clients only (recommended)</option>
                    <option value="legacy-hs256">Native + in-browser sessions (legacy)</option>
                  </select>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {form.tokenMode === "eddsa"
                      ? "The relay only checks tokens and holds no secret that can create them."
                      : "Needed for in-browser sessions. The relay shares the control plane's signing secret (TUNNEL_HMAC_SECRET and TUNNEL_ENC_KEY). You can upgrade to native-only later; that can't be undone."}
                  </p>
                </Field>
              )}
              <Field label="Guacamole URL — browser (optional)">
                <input
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-ring"
                  placeholder="wss://relay.example.com/guac"
                  maxLength={RELAY_LIMITS.urlMaxLength}
                  value={form.guacUrl}
                  onChange={(e) => setForm({ ...form, guacUrl: e.target.value })}
                />
              </Field>
              <Field label="WASM bridge URL — browser (optional)">
                <input
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-ring"
                  placeholder="wss://relay.example.com/bridge"
                  maxLength={RELAY_LIMITS.urlMaxLength}
                  value={form.bridgeUrl}
                  onChange={(e) => setForm({ ...form, bridgeUrl: e.target.value })}
                />
              </Field>
              <div className="flex items-center gap-6 pt-1">
                <Check label="Default" checked={form.isDefault} onChange={(v) => setForm({ ...form, isDefault: v })} />
                <Check label="Enabled" checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} />
              </div>
              {formError && <p className="text-sm text-red-600 dark:text-red-400">{formError}</p>}
            </div>

            <div className="mt-5 flex items-center justify-end gap-3">
              <button
                className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
                onClick={() => setForm(null)}
              >
                Cancel
              </button>
              <button
                className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
                disabled={saving}
                onClick={submit}
              >
                {saving ? "Saving…" : form.id ? "Save" : "Add relay"}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!upgradeTarget}
        onOpenChange={(o) => !o && setUpgradeTarget(null)}
        title="Switch to per-workspace keys"
        description={`Only do this AFTER "${upgradeTarget?.label ?? ""}" has been reinstalled with its relay key (Agent & relay keys below). Connections through it fail until the relay runs in per-workspace mode. Browser (Guacamole / WASM) sessions are not available on per-workspace relays. This cannot be switched back.`}
        confirmLabel="Switch"
        variant="destructive"
        onConfirm={() => {
          if (upgradeTarget) updateRelay.mutate({ id: upgradeTarget.id, tokenMode: "eddsa" });
          setUpgradeTarget(null);
        }}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title="Delete relay"
        description={`Remove "${deleteTarget?.label ?? ""}"? Sessions can no longer tunnel through it. This is a soft delete and can be recovered.`}
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={() => {
          if (deleteTarget) deleteRelay.mutate(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-xs font-medium text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}
