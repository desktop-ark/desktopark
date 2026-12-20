// ============================================================================
// BENCHED 2026-07-27 — noVNC browser client (VNC protocol, web canvas).
//
// Not in use, and not being worked on. The implementation below is commented
// out rather than deleted so it can be revived without digging through git.
//
// Why it was benched:
//   - The `@novnc/novnc` package is removed from package.json. Its top-level
//     `await` was the ONLY reason next.config.ts carried the webpack
//     `topLevelAwait` experiment, and a custom webpack config makes the
//     Next.js 16 Turbopack-by-default build fail.
//   - VNC is benched end-to-end, not just in the browser: /api/desktops/[id]/
//     rdp-info and /api/test-tunnel now REJECT protocol="vnc" rather than keep
//     minting signed relay tokens for an unwatched path.
//
// To revive: re-add `@novnc/novnc` to package.json, un-bench the two API
// branches, restore "vnc" to ConnectProtocol + the protocol toggle, and restore
// the VNC render branch in connect/[id]/page.tsx.
// ============================================================================

export {};

// "use client";
//
// import { useEffect, useRef } from "react";
//
// /**
//  * VNC desktop canvas powered by noVNC (RFB protocol decoded directly in browser).
//  *
//  * Uses a raw WebSocket tunnel to the VNC server via the Go relay's /vnc-tunnel
//  * endpoint. noVNC handles the RFB handshake and VNC authentication directly —
//  * no guacd in the path means one decode step instead of three.
//  */
//
// interface VncDesktopProps {
//   /** WebSocket URL for the vnc-tunnel relay endpoint */
//   wsUrl: string;
//   /** JWS token (passed as query param to authenticate with the relay) */
//   token: string;
//   /** VNC username — needed for macOS ARD auth */
//   vncUsername?: string;
//   /** VNC password — used client-side for RFB VNC auth challenge */
//   vncPassword: string;
//   /** Called when the connection is closed */
//   onDisconnect?: () => void;
//   /** Called on connection error with a human-readable message */
//   onError?: (message: string) => void;
//   /** Called once the RFB session is connected */
//   onReady?: () => void;
// }
//
// export default function VncDesktop({
//   wsUrl,
//   token,
//   vncUsername,
//   vncPassword,
//   onDisconnect,
//   onError,
//   onReady,
// }: VncDesktopProps) {
//   const containerRef = useRef<HTMLDivElement>(null);
//   // eslint-disable-next-line @typescript-eslint/no-explicit-any
//   const rfbRef = useRef<any>(null);
//
//   const onDisconnectRef = useRef(onDisconnect);
//   const onErrorRef = useRef(onError);
//   const onReadyRef = useRef(onReady);
//   useEffect(() => { onDisconnectRef.current = onDisconnect; }, [onDisconnect]);
//   useEffect(() => { onErrorRef.current = onError; }, [onError]);
//   useEffect(() => { onReadyRef.current = onReady; }, [onReady]);
//
//   useEffect(() => {
//     if (!containerRef.current) return;
//
//     let mounted = true;
//     // Set once we report a failure (bad password, security failure). Stops the
//     // follow-up "disconnect" event from overwriting the message or closing the
//     // tab as if it were a clean teardown.
//     let errored = false;
//
//     // --- noVNC disabled ---------------------------------------------------
//     // The @novnc/novnc package is no longer installed, so the dynamic import
//     // below is commented out to keep the build resolvable. The VNC path was
//     // not usable anyway. To re-enable: add @novnc/novnc back to package.json,
//     // install it, and un-comment the block below.
//     console.warn("[noVNC] VNC client is disabled.");
//     onErrorRef.current?.("VNC connection is currently unavailable.");
//     return () => { mounted = false; };
//
//     /* eslint-disable no-unreachable */
//     /*
//     // Dynamic import — noVNC uses browser APIs
//     console.log("[noVNC] Loading module...");
//     import("@novnc/novnc").then((mod) => {
//       console.log("[noVNC] Module loaded, exports:", Object.keys(mod));
//       const RFB = mod.default || mod;
//       if (!mounted || !containerRef.current) return;
//
//       // Build WS URL with token as query param
//       const tunnelBase = wsUrl.replace(/\/+$/, "");
//       const fullUrl = `${tunnelBase}?token=${encodeURIComponent(token)}`;
//       console.log("[noVNC] Connecting to:", fullUrl.substring(0, 80) + "...");
//
//       const creds = { password: vncPassword, username: vncUsername || "" };
//       let credentialAttempts = 0;
//
//       try {
//         const rfb = new RFB(containerRef.current, fullUrl, {
//           credentials: creds,
//         });
//
//         rfb.scaleViewport = true;
//         rfb.resizeSession = true;   // Ask VNC server to resize to our viewport (fewer pixels = less data)
//         rfb.qualityLevel = 6;       // 0-9, lower = faster but blurrier. 6 is a good balance.
//         rfb.compressionLevel = 2;   // 0-9, lower = less CPU on server, slightly more bandwidth
//
//         rfb.addEventListener("connect", () => {
//           console.log("[noVNC] Connected successfully");
//           if (mounted) onReadyRef.current?.();
//         });
//
//         rfb.addEventListener("credentialsrequired", (e: { detail: { types: string[] } }) => {
//           credentialAttempts++;
//           console.log("[noVNC] Credentials requested, types:", e.detail.types, "attempt:", credentialAttempts);
//           if (credentialAttempts > 1) {
//             console.error("[noVNC] Credentials rejected by server, disconnecting");
//             errored = true;
//             rfb.disconnect();
//             if (mounted) onErrorRef.current?.("Authentication failed — check your username and password.");
//             return;
//           }
//           rfb.sendCredentials(creds);
//         });
//
//         rfb.addEventListener("disconnect", (e: { detail: { clean: boolean } }) => {
//           console.log("[noVNC] Disconnected, clean:", e.detail.clean);
//           if (!mounted || errored) return;
//           if (e.detail.clean) {
//             onDisconnectRef.current?.();
//           } else {
//             onErrorRef.current?.("VNC connection lost unexpectedly.");
//           }
//         });
//
//         rfb.addEventListener("securityfailure", (e: { detail: { status: number; reason?: string } }) => {
//           console.error("[noVNC] Security failure:", e.detail);
//           if (!mounted) return;
//           errored = true;
//           const reason = e.detail.reason ?? "Authentication failed — check your username and password.";
//           onErrorRef.current?.(reason);
//         });
//
//         rfbRef.current = rfb;
//         console.log("[noVNC] RFB instance created");
//       } catch (err) {
//         console.error("[noVNC] RFB constructor threw:", String(err));
//         errored = true;
//         if (mounted) onErrorRef.current?.("Could not start the VNC connection.");
//       }
//     }).catch((err) => {
//       if (!mounted) return;
//       console.error(`[noVNC] Failed to load module: ${String(err)}`);
//       errored = true;
//       onErrorRef.current?.("Failed to load VNC client.");
//     });
//
//     return () => {
//       mounted = false;
//       if (rfbRef.current) {
//         try { rfbRef.current.disconnect(); } catch { -- best-effort }
//         rfbRef.current = null;
//       }
//     };
//     */
//     /* eslint-enable no-unreachable */
//   }, [wsUrl, token, vncUsername, vncPassword]);
//
//   return (
//     <div
//       ref={containerRef}
//       className="flex-1 w-full bg-black overflow-hidden"
//     />
//   );
// }
