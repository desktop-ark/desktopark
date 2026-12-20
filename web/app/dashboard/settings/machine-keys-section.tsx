"use client";

import { useState } from "react";
import { Plus, Trash2, KeyRound, ShieldAlert } from "lucide-react";
import { ConfirmDialog } from "../components/confirm-dialog";
import { Modal, Field, CopyBox, formatDate } from "@/app/components/ui/admin-modal";
import { cn } from "@/lib/utils";
import { MACHINE_KEY_LIMITS } from "@/lib/machine-key-limits";
import { validateClusterId } from "@/lib/validation";
import { useRelaysAdmin } from "./use-relays";
import {
  useMachineKeys,
  useCreateMachineKey,
  useRevokeMachineKey,
  type MachineKey,
  type MachineKeyKind,
  type MintedMachineKey,
} from "./use-machine-keys";

const INPUT =
  "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

/**
 * Agent + relay keys — Settings -> Connection, admin only.
 *
 * Each on-prem machine this workspace runs gets its OWN key: an agent key is
 * bound to one cluster, a relay key to one relay endpoint. The server derives
 * the workspace from the key, so nothing installed on customer hardware can act
 * for any other workspace. Keys don't expire — revoke to cut a machine off.
 */
export function MachineKeysSection() {
  const { data, isLoading, error } = useMachineKeys();
  const { data: relays } = useRelaysAdmin();
  const createKey = useCreateMachineKey();
  const revokeKey = useRevokeMachineKey();

  const [showAdd, setShowAdd] = useState(false);
  const [kind, setKind] = useState<MachineKeyKind>("agent");
  const [label, setLabel] = useState("");
  const [clusterId, setClusterId] = useState("");
  const [relayId, setRelayId] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [minted, setMinted] = useState<MintedMachineKey | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<MachineKey | null>(null);

  const keys = data?.keys ?? [];
  const atCap = keys.length >= (data?.max ?? MACHINE_KEY_LIMITS.MAX_ACTIVE_PER_WORKSPACE);

  const openAdd = () => {
    setKind("agent");
    setLabel("");
    setClusterId("");
    setRelayId(relays?.[0]?.id ?? "");
    setAddError(null);
    setMinted(null);
    setShowAdd(true);
  };
  const closeAdd = () => {
    setShowAdd(false);
    setMinted(null);
  };

  const submitAdd = () => {
    const name = label.trim();
    if (name.length < MACHINE_KEY_LIMITS.LABEL_MIN_LENGTH) {
      return setAddError(`Key name must be at least ${MACHINE_KEY_LIMITS.LABEL_MIN_LENGTH} characters`);
    }
    if (kind === "agent") {
      const c = validateClusterId(clusterId);
      if (!c.valid) return setAddError(c.error ?? "Invalid cluster identifier");
    } else if (!relayId) {
      return setAddError("Select a relay");
    }
    setAddError(null);
    createKey.mutate(
      kind === "agent"
        ? { kind, label: name, clusterId: clusterId.trim() }
        : { kind, label: name, relayEndpointId: relayId },
      {
        onSuccess: (res) => setMinted(res),
        onError: (e) => setAddError((e as Error).message),
      }
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-teal" />
            Agent &amp; relay keys
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            One key per on-prem agent (bound to a cluster) or relay. Never expires — revoke to cut
            the machine off.
          </p>
        </div>
        <button
          className="flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
          onClick={openAdd}
          disabled={atCap}
          title={atCap ? "Key limit reached — revoke one first" : undefined}
        >
          <Plus className="h-3.5 w-3.5" />
          Add key
        </button>
      </div>

      {isLoading ? (
        <div className="h-32 rounded-xl border border-border bg-card animate-pulse" />
      ) : error ? (
        <p className="text-sm text-red-600 dark:text-red-400">Couldn&apos;t load keys.</p>
      ) : keys.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
          No keys yet. Add one for each agent or relay you install.
        </div>
      ) : (
        <div className="max-h-[420px] overflow-auto rounded-xl border border-border bg-card">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-muted/60 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Key</th>
                <th className="px-3 py-2 text-left font-medium">Bound to</th>
                <th className="px-3 py-2 text-left font-medium">Added</th>
                <th className="px-3 py-2 text-left font-medium">Last used</th>
                <th className="px-3 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id} className="border-t border-border">
                  <td className="px-3 py-2">
                    <div className="font-medium text-foreground">{k.label}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">{k.keyPrefix}…</div>
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">
                    <span className="mr-1.5 rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium uppercase">
                      {k.kind}
                    </span>
                    {k.kind === "agent" ? k.clusterId : (k.relayLabel ?? "deleted relay")}
                  </td>
                  <td className="px-3 py-2 text-muted-foreground">{formatDate(k.createdAt)}</td>
                  <td className="px-3 py-2 text-muted-foreground">
                    {k.lastUsedAt ? formatDate(k.lastUsedAt) : "Never"}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center justify-end">
                      <button
                        className="rounded-md p-1.5 text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
                        onClick={() => setRevokeTarget(k)}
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

      {showAdd && (
        <Modal onClose={closeAdd}>
          {minted ? (
            <MintedKeyView minted={minted} onDone={closeAdd} />
          ) : (
            <>
              <h3 className="text-lg font-semibold text-card-foreground">Add key</h3>
              <div className="mt-4 space-y-3">
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
                  {(["agent", "relay"] as const).map((k) => (
                    <button
                      key={k}
                      className={cn(
                        "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                        kind === k ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                      )}
                      onClick={() => setKind(k)}
                    >
                      {k === "agent" ? "Agent (cluster)" : "Relay"}
                    </button>
                  ))}
                </div>
                <Field label="Key name">
                  <input
                    className={INPUT}
                    placeholder={kind === "agent" ? "proxmox-agent-01" : "dmz-relay-01"}
                    maxLength={MACHINE_KEY_LIMITS.LABEL_MAX_LENGTH}
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </Field>
                {kind === "agent" ? (
                  <Field label="Cluster ID (must match the agent's AGENT_CLUSTER_ID)">
                    <input
                      className={INPUT}
                      placeholder="pve-cluster-01"
                      maxLength={200}
                      value={clusterId}
                      onChange={(e) => setClusterId(e.target.value)}
                    />
                  </Field>
                ) : (
                  <Field label="Relay">
                    <select className={INPUT} value={relayId} onChange={(e) => setRelayId(e.target.value)}>
                      {(relays ?? []).length === 0 && <option value="">Add a relay first</option>}
                      {(relays ?? []).map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label}
                        </option>
                      ))}
                    </select>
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
                  disabled={createKey.isPending}
                  onClick={submitAdd}
                >
                  {createKey.isPending ? "Adding…" : "Add key"}
                </button>
              </div>
            </>
          )}
        </Modal>
      )}

      <ConfirmDialog
        open={!!revokeTarget}
        onOpenChange={(o) => !o && setRevokeTarget(null)}
        title="Revoke key"
        description={`The ${revokeTarget?.kind ?? ""} using "${revokeTarget?.label ?? ""}" is cut off on its next request and needs a new key to come back.`}
        confirmLabel="Revoke"
        variant="destructive"
        onConfirm={() => {
          if (revokeTarget) revokeKey.mutate(revokeTarget.id);
          setRevokeTarget(null);
        }}
      />
    </div>
  );
}

/** Shown-once view: the key plus every other env value the machine needs. */
function MintedKeyView({ minted, onDone }: { minted: MintedMachineKey; onDone: () => void }) {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const envBlock =
    minted.kind === "agent" && minted.agentSetup
      ? [
          `AGENT_WEB_URL=${origin}`,
          `AGENT_WORKSPACE=${minted.agentSetup.workspace}`,
          `AGENT_DB_IDENTIFIER=${minted.agentSetup.dbIdentifier}`,
          `AGENT_CLUSTER_ID=${minted.agentSetup.clusterId}`,
          `AGENT_INTERNAL_SECRET=${minted.key}`,
        ].join("\n")
      : [
          `RELAY_ID=${minted.relaySetup?.relayId ?? ""}`,
          `TUNNEL_VERIFY_PUBKEY=${minted.relaySetup?.verifyPublicKey ?? "NOT CONFIGURED - contact support"}`,
          `WEB_BASE_URL=${origin}`,
          `RELAY_MACHINE_KEY=${minted.key}`,
        ].join("\n");

  return (
    <>
      <h3 className="text-lg font-semibold text-card-foreground">Key created</h3>
      <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          This is the only time this key is shown. We store only a hash and cannot show it again.
        </span>
      </div>
      <p className="mt-4 mb-1 text-xs font-medium text-muted-foreground">
        {minted.kind === "agent"
          ? "Add these lines to the agent's agent.env"
          : "Add these lines to the relay's .env, then re-run install-relay.sh"}
      </p>
      <CopyBox value={envBlock} />
      {minted.kind === "relay" && (
        <p className="mt-2 text-xs text-muted-foreground">
          Set this relay to per-workspace keys in the relay list once the relay is reinstalled.
        </p>
      )}
      <div className="mt-5 flex items-center justify-end">
        <button
          className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors"
          onClick={onDone}
        >
          Done
        </button>
      </div>
    </>
  );
}
