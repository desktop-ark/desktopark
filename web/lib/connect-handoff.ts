import type { RdpQualityPreset, RdpNetworkType } from "@/lib/tunnel-limits";

// ============================================================================
// Connect handoff contract — shared between the dashboard <ConnectDialog> and
// the full-screen /connect/[id] canvas tab.
//
// The dialog collects credentials in the dashboard tab and opens the canvas in
// a NEW tab. Rather than pass the password through the URL (which would leak it
// into browser history / server logs / referrers), we hand it over in-memory
// via window.postMessage, locked to our own origin. The child pings READY once
// mounted; the parent replies with CREDS. Creds never touch the URL or storage.
// ============================================================================

export const CONNECT_HANDOFF_READY = "ark-connect-ready" as const;
export const CONNECT_HANDOFF_CREDS = "ark-connect-creds" as const;

export type ConnectProtocol = "rdp" | "vnc";

export type ConnectCreds = {
  protocol: ConnectProtocol;
  /** RDP decode: "server" = guacd, "client" = IronRDP WASM (client TLS/NLA),
   *  "wasm" = FreeRDP bridge streaming RemoteFX tiles for in-browser WASM decode. */
  decodeMode: "server" | "client" | "wasm";
  /** Server-side (guacd) quality preset — resolution/color/font smoothing bundle. */
  quality: RdpQualityPreset;
  /** RDP connection type (WASM bridge → FreeRDP /network:). WASM route only. */
  network?: RdpNetworkType;
  rdpUsername: string;
  rdpPassword: string;
  /** Optional AD domain. Currently never collected in the UI (field hidden). */
  rdpDomain?: string;
  vncUsername: string;
  vncPassword: string;
};

/** child → parent: "I'm mounted, send me the credentials." */
export type ConnectReadyMessage = {
  type: typeof CONNECT_HANDOFF_READY;
  desktopId: string;
};

/** parent → child: the credentials for this session (in-memory only). */
export type ConnectCredsMessage = {
  type: typeof CONNECT_HANDOFF_CREDS;
  desktopId: string;
  creds: ConnectCreds;
};
