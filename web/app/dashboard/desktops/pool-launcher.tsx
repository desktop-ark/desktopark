"use client";

import { useState } from "react";
import { MonitorPlay } from "lucide-react";
import { PoolCard } from "@/app/dashboard/desktops/components/pool-card";
import { ConnectDialog } from "./connect-dialog";
import { useMyPools, useLeasePool, type EntitledPool } from "@/lib/hooks/use-vdi-pools";

/**
 * End-user "pick a pool → connect" surface. Shows only the pools the current user
 * is entitled to (GET /api/pools/mine), each with a prominent Connect button.
 *
 * The user never sees an IP or a VM GUID: on connect we lease a desktop from the
 * pool (the broker assigns one server-side, enforcing entitlement + capacity),
 * then hand the returned desktopId to the existing /connect/[id] renderer. The
 * `?pool=` param lets that page release the lease on disconnect.
 *
 * Hidden entirely when the user is entitled to no pools, so it never clutters the
 * page for members who only manage desktops directly.
 */
export function PoolLauncher({ enabled = true }: { enabled?: boolean }) {
  const { data: pools, isLoading } = useMyPools(enabled);
  const leasePool = useLeasePool();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // The leased desktop we're collecting credentials for (drives <ConnectDialog>).
  const [target, setTarget] = useState<{ desktopId: string; poolId: string } | null>(null);

  if (!enabled) return null;
  if (isLoading) return null;
  if (!pools || pools.length === 0) return null;

  async function handleConnect(pool: EntitledPool) {
    setPendingId(pool.id);
    setErrors((e) => ({ ...e, [pool.id]: "" }));
    try {
      // KNOWN GAP — this surface leases BEFORE collecting credentials, so it has no Windows
      // account to send, and leasing now requires one (entitlement is keyed on it). The server
      // refuses with a 400 rather than leasing unchecked, which is the correct direction to
      // fail: no silent fallback to an unentitled lease. This launcher is already inert for
      // the same underlying reason — /api/pools/mine needs that identity too — and both are
      // fixed together by giving the web the desktop sign-in the Windows client has.
      const lease = await leasePool.mutateAsync({ poolId: pool.id, osUsername: "" });
      // Collect credentials in the dialog; it hands them to the canvas tab.
      // ?pool lets that tab release the lease on disconnect.
      setTarget({ desktopId: lease.desktopId, poolId: pool.id });
    } catch (err) {
      // Generic, server-sourced message (broker maps NOT_ENTITLED / NO_CAPACITY /
      // USER_LIMIT to safe text) — nothing internal leaks to the client.
      setErrors((e) => ({
        ...e,
        [pool.id]: err instanceof Error ? err.message : "Could not connect",
      }));
    } finally {
      setPendingId(null);
    }
  }

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold text-foreground">Connect to a desktop</h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {pools.map((pool) => (
          <PoolCard
            key={pool.id}
            icon={MonitorPlay}
            title={pool.name}
            subtitle={pool.description || `${pool.assignmentModel} pool`}
            enabled={pool.enabled}
            stats={[{ label: "Ready", value: pool.available }]}
            onConnect={() => handleConnect(pool)}
            connectLabel="Connect"
            connectPending={pendingId === pool.id}
            connectDisabled={!pool.enabled}
            error={errors[pool.id] || undefined}
          />
        ))}
      </div>

      <ConnectDialog
        open={!!target}
        desktopId={target?.desktopId ?? null}
        poolId={target?.poolId ?? null}
        onClose={() => {
          // Cancelled before launching — return the leased desktop to the pool now rather
          // than waiting for the activation window. Best-effort, and currently a no-op:
          // this surface has no Windows account to send (see handleConnect), so the server
          // refuses the release and the reservation lapses on its own instead. Correct
          // direction to fail — it just costs the 10-minute window.
          if (target) {
            void fetch(`/api/pools/${encodeURIComponent(target.poolId)}/lease`, {
              method: "DELETE",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ desktopId: target.desktopId, username: "" }),
              keepalive: true,
            }).catch(() => {});
          }
          setTarget(null);
        }}
        onLaunched={() => setTarget(null)}
      />
    </section>
  );
}
