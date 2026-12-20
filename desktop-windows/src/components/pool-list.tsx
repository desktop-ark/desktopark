import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
// Layers is the EMPTY-STATE icon only — the per-pool card icon was removed. Dropping it from
// this import compiled fine and would have crashed at runtime for any user with no pools.
import { Loader2, AlertCircle, Play, Layers } from "lucide-react";
import { usePools, leasePool } from "@/hooks/use-pools";
import { useRdpConnect } from "@/hooks/use-rdp-connect";
import { useWindowsIdentity } from "@/hooks/use-windows-identity";
import { DesktopSignIn } from "@/components/desktop-signin";
import { SessionPrefs } from "@/components/session-prefs";
import { probeRdpIdentity } from "@/lib/tauri";
import {
  type LauncherPrefs,
  POOL_PROBE_TIMEOUT_MS,
  RDP_DEFAULT_PORT,
} from "@/lib/config";
import { loadPrefs, savePrefs } from "@/lib/storage";
import { tauriErrorMessage } from "@/lib/utils";
import type { LeaseResult } from "@/lib/types";

interface PoolListProps {
  /** Called once a session has launched (parent flips to the connected view).
   *  Carries the server session id so the parent can release the slot on
   *  disconnect. */
  onConnected: (sessionId?: string) => void;
  /** False when the workspace has no relay. Pools still work over a direct LAN
   *  route; only a launch that would need the relay is refused. */
  hasRelay: boolean;
}

/**
 * The user's entitled pools.
 *
 * Windows sign-in happens FIRST (DesktopSignIn), because pool entitlement is
 * keyed on the Windows account — without it there is nothing to list. Once
 * signed in, picking a pool runs straight through: lease a ready desktop
 * (POST /api/pools/:id/lease) → mint a tunnel → launch sdl-freerdp with the
 * credentials already held in memory. No second prompt, which is the whole point
 * of collecting them up front.
 */
export function PoolList({ onConnected, hasRelay }: PoolListProps) {
  const { identity, rdpUsername, signOut } = useWindowsIdentity();
  const { data: pools, isLoading, error, refetch, isFetching } = usePools(identity?.username ?? "");
  const [busyPoolId, setBusyPoolId] = useState<string | null>(null);
  const [connectError, setConnectError] = useState("");
  // What the connect is DOING right now, and which machine it picked. A pool connect is two
  // server round-trips behind one click; with only a "Starting…" spinner, a failure gave no
  // way to tell whether the lease or the tunnel failed, or which desktop was even involved.
  const [progress, setProgress] = useState("");
  // Remembered so an ERROR can name the machine too — by the time it fails, `progress` has
  // been cleared, and "couldn't start that desktop" without a desktop name is unactionable.
  const leasedRef = useRef<LeaseResult | null>(null);
  // Display prefs shared with the manual launcher's storage, so a resolution chosen in one
  // place is the resolution used in the other. Codec/network are NOT taken from here at
  // launch — they're pinned below.
  // loadPrefs already spreads over DEFAULT_PREFS, so a stored blob missing a key can
  // never yield undefined.
  const [prefs, setPrefs] = useState<LauncherPrefs>(loadPrefs);
  const rdpConnect = useRdpConnect();

  const updatePrefs = (p: LauncherPrefs) => {
    setPrefs(p);
    savePrefs(p);
  };

  // Lease → connect as one user-visible action. The lease reserves a desktop, so
  // a failure after it must not leave the box held: useRdpConnect already
  // releases the session slot on a failed handshake.
  const launch = useMutation({
    mutationFn: async (poolId: string): Promise<{ serverSessionId?: string }> => {
      const poolName = pools?.find((p) => p.id === poolId)?.name ?? "pool";
      setProgress(`Reserving a desktop in ${poolName}…`);
      const leased: LeaseResult = await leasePool(poolId, identity!.username);
      leasedRef.current = leased;
      const where = `${leased.desktopName}${leased.ipAddress ? ` · ${leased.ipAddress}` : ""}`;
      // WHICH machine did we get? Without this a failed connect names nothing, and the next
      // question is always "which box was that". Logged before the connect so it survives a
      // failure in the step after.
      console.log(
        `[pool] ${leased.reused ? "reconnecting to" : "leased"} ${leased.desktopName} ` +
          `pool=${poolName} ip=${leased.ipAddress ?? "unknown"} ` +
          `domain=${leased.domain ?? "(workgroup)"} user=${identity!.username} id=${leased.desktopId}`
      );
      // ---- Route decision: direct LAN vs relay (server-stated per-pool policy) ----
      // "auto" probes the leased box's IP with a credential-free TLS handshake and
      // direct-dials ONLY when the presented RDP cert names this exact desktop —
      // anything else (timeout, refused, wrong CN, no IP) silently uses the relay.
      // A stale lease IP fails the probe and lands on the relay, which resolves the
      // live IP itself — auto mode self-heals DHCP drift. A missing field means an
      // older server that predates the policy: treated as "auto".
      const mode = leased.connectMode ?? "auto";
      let direct: { host: string; port: number } | undefined;
      if (mode !== "relay-only") {
        if (!leased.ipAddress) {
          if (mode === "direct-only") {
            throw new Error("That desktop has no known address for a direct connection.");
          }
          console.log("[pool] no IP on lease — using relay");
        } else {
          // No progress line for the probe — routing is deliberately invisible in the
          // launcher (the "Reserving…" message simply stays up for the <1s it takes).
          // The route a session took shows ONLY in the in-session side panel
          // ("Route: Direct/Relay" via DESKTOPARK_TRANSPORT).
          const probe = await probeRdpIdentity(
            leased.ipAddress,
            RDP_DEFAULT_PORT,
            leased.desktopName,
            POOL_PROBE_TIMEOUT_MS
          ).catch((e) => ({ verified: false, reason: String(e) }));
          console.log(
            `[pool] direct probe ${leased.ipAddress}: ${probe.verified ? "verified" : "no"} (${probe.reason})`
          );
          if (probe.verified) {
            direct = { host: leased.ipAddress, port: RDP_DEFAULT_PORT };
          } else if (mode === "direct-only") {
            throw new Error("Couldn't reach that desktop directly. Please try again.");
          }
        }
      }
      // LAN-only install (no relay): a session that would need the relay can't run.
      if (!direct && !hasRelay) {
        throw new Error(
          "That desktop isn't reachable directly and no relay is configured. Ask an admin to check the pool's connection mode."
        );
      }
      setProgress(
        `${leased.reused ? "Reconnecting to" : "Connecting to"} ${where} — ${poolName}`
      );
      return rdpConnect.mutateAsync({
        desktopId: leased.desktopId,
        username: identity!.username,
        password: identity!.password,
        // Comes back with the lease, resolved from the pool's domain-join account. NLA through
        // the relay needs the session qualified as DOMAIN\user, and the ONLY domain that can be
        // correct is the one the desktop was joined to — so the server states it and we use it.
        // The user never types it and there is no field for it.
        //
        // "." (the local machine authority) for a WORKGROUP pool, NOT an empty string. Empty
        // would send a bare username, and a bare username is exactly what fails NLA through the
        // relay: the engine dials loopback, so SSPI resolves the wrong authority and the
        // handshake dies even though the same local account works on a direct LAN connect.
        // ".\user" names the guest's own account database, which is where a workgroup pool's
        // local accounts actually live.
        domain: leased.domain ?? ".",
        // Codec + network are pinned for pool sessions, not read from the shared
        // stored prefs: the pooled tab no longer shows either knob, and honouring
        // an invisible stored value (e.g. "progressive" saved before the H.264
        // rollout) would make sessions quietly worse with no way to see why.
        // H.264 = the tuned GPU path (server falls back per-region if AVC is
        // unavailable); LAN = the same bitrate budget DEFAULT_PREFS ships.
        prefs: { ...prefs, codec: "h264", network: "lan" },
        // Set ONLY when the identity probe verified the target (see route decision above).
        direct,
      });
    },
    onMutate: (poolId: string) => {
      setBusyPoolId(poolId);
      setConnectError("");
      setProgress("");
      leasedRef.current = null;
    },
    onSuccess: (result) => onConnected(result.serverSessionId),
    onError: (e) => {
      // Name the machine in the failure. Which desktop failed is the first thing anyone asks,
      // and it is the difference between "the pool is broken" and "that one box is bad".
      const d = leasedRef.current;
      const where = d
        ? ` (${d.desktopName}${d.ipAddress ? ` · ${d.ipAddress}` : ""})`
        : " while reserving a desktop";
      const detail = tauriErrorMessage(e, "Couldn't start that desktop. Please try again.");
      console.error(`[pool] connect FAILED${where}: ${detail}`);
      setConnectError(`${detail}${where}`);
    },
    onSettled: () => {
      setBusyPoolId(null);
      setProgress("");
    },
  });

  // REMOVED: the "no VITE_RDP_DOMAIN in this build" wall. The domain is no longer a build-time
  // constant that could be missing — it arrives with each lease, resolved from that pool's
  // domain-join account, so it is right per pool instead of right per installer. A pool with no
  // join account returns null, which means WORKGROUP and is a working configuration, not a
  // misconfiguration to block on.

  // No Windows account yet → collect it before anything else.
  if (!identity) return <DesktopSignIn />;

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-8 w-8 animate-spin text-ocean" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
        <AlertCircle className="h-10 w-10 text-danger" />
        <p className="text-sm text-muted-foreground">Couldn&apos;t load your pools.</p>
        <button type="button" className="ark-btn ark-btn--secondary mt-2" onClick={signOut}>
          Use a different account
        </button>
      </div>
    );
  }

  return (
    <>
      {/* Who we're connecting as — and an escape hatch to switch accounts, which
          also drops the in-memory password. */}
      <div className="mb-3 flex items-center justify-between gap-3">
        <p className="truncate text-xs text-muted-foreground">
          Connecting as <span className="font-medium text-foreground">{rdpUsername}</span>
        </p>
        {/* Pool access is granted by an admin elsewhere, so this list can go stale with no
            local signal. An explicit refresh is the honest answer — the alternative is every
            client polling on a short timer for a change that happens once. */}
        <button
          type="button"
          className="shrink-0 text-xs font-medium text-ocean hover:underline disabled:opacity-40"
          onClick={() => refetch()}
          disabled={isFetching || launch.isPending}
        >
          {isFetching ? "Refreshing…" : "Refresh"}
        </button>
        <button
          type="button"
          className="shrink-0 text-xs font-medium text-ocean hover:underline disabled:opacity-40"
          onClick={signOut}
          disabled={launch.isPending}
        >
          Change
        </button>
      </div>

      {/* Live status for the two-step launch (reserve → connect). Names the pool and the exact
          machine, so "it's just spinning" becomes "it's connecting to ARK-ABC12 at 10.0.0.42"
          and a failure is attributable to a box rather than to the whole pool. */}
      {progress && (
        <p className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
          <span className="ark-spinner ark-spinner--sm" />
          {progress}
        </p>
      )}

      {connectError && <p className="mb-3 text-sm font-medium text-danger">{connectError}</p>}

      {pools && pools.length > 0 ? (
        <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {pools.map((p) => {
            const busy = busyPoolId === p.id;
            // A returning user's desktop is ASSIGNED (never back in the pool), so
            // "0 available" must not grey the button on them — their click is a
            // reconnect, not a fresh claim, and the broker allows it even at 0
            // free (and even in maintenance mode).
            const reconnect = !!p.yourDesktopName;
            const disabled =
              !p.enabled || (p.available <= 0 && !reconnect) || launch.isPending;
            return (
              <div
                key={p.id}
                className="ark-card flex items-center justify-between gap-4 border border-border bg-card p-4 shadow-[var(--shadow-sm)]"
              >
                <div className="min-w-0">
                  <p className="truncate font-display font-bold text-card-foreground">
                    {p.name}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {/* "Your desktop" beats the free count: telling the owner of a
                        box "None available" reads as a contradiction of the admin
                        view showing their disconnected session sitting right there. */}
                    {reconnect
                      ? `Your desktop: ${p.yourDesktopName}`
                      : p.available > 0
                        ? `${p.available} available`
                        : "None available"}
                    <span className="capitalize"> · {p.assignmentModel}</span>
                  </p>
                </div>
                <button
                  onClick={() => launch.mutate(p.id)}
                  disabled={disabled}
                  className="ark-btn ark-btn--primary ark-btn--sm inline-flex shrink-0 items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {busy ? (
                    <span className="ark-spinner ark-spinner--sm" />
                  ) : (
                    <Play className="h-3 w-3" />
                  )}
                  {busy ? "Starting…" : reconnect ? "Reconnect" : "Connect"}
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="ark-card mb-3 flex flex-col items-center justify-center gap-2 border border-border bg-card py-16 text-center shadow-[var(--shadow-sm)]">
          <Layers className="h-10 w-10 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">
            No pools assigned to <span className="font-medium text-foreground">{rdpUsername}</span>.
          </p>
          {/* Naming the account matters here: the usual cause is access granted to a DIFFERENT
              username than the one signed in, and "no pools assigned" alone doesn't reveal
              that. Refresh is first because the second-usual cause is access granted moments
              ago — the result is cached until it is asked for again. */}
          <p className="max-w-sm text-xs text-muted-foreground">
            If an admin just granted access, hit Refresh — this list is cached, not live.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              className="ark-btn ark-btn--primary"
              onClick={() => refetch()}
              disabled={isFetching}
            >
              {isFetching ? "Refreshing…" : "Refresh"}
            </button>
            <button type="button" className="ark-btn ark-btn--secondary" onClick={signOut}>
              Use a different account
            </button>
          </div>
        </div>
      )}

      {/* Resolution / multi-monitor / perf HUD for pool sessions (codec + network are
          pinned at launch above). See the header note in session-prefs.tsx for why this
          should end up as a per-pool server-side policy rather than a per-device toggle. */}
      <SessionPrefs prefs={prefs} onPrefs={updatePrefs} disabled={launch.isPending} />
    </>
  );
}
