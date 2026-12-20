// ============================================================================
// BENCHED 2026-07-27 — IronRDP browser client ("Client-side RDP" decode mode).
//
// Not in use, and not being worked on. The implementation below is commented
// out rather than deleted so it can be revived without digging through git.
//
// Why it was benched:
//   - The `ironrdp-web` package (packages/ironrdp-web) is removed from
//     package.json. Its ESM `.wasm` import was the ONLY reason next.config.ts
//     carried a custom webpack block (`asyncWebAssembly`), and a custom webpack
//     config makes the Next.js 16 Turbopack-by-default build fail.
//   - The server side is benched with it: /api/desktops/[id]/rdp-info and
//     /api/test-tunnel now REJECT mode="ironrdp" rather than keep minting
//     signed relay tokens for a path nobody uses, tests, or watches.
//
// To revive: re-add `ironrdp-web` to package.json, un-bench the two API
// branches, restore "client" in ConnectDecodeMode + the toggle button, and
// either restore the webpack block OR (better) rebuild the package with
// `wasm-pack --target web` and serve it from public/ the way /wasm-rdp2/ does,
// which needs no bundler config at all.
//
// NOT to be confused with the "WASM (RemoteFX)" mode — that is wasm-desktop.tsx
// + /wasm-rdp2/rdp-decoder.js, a separate Emscripten build that is ACTIVE.
// ============================================================================

export {};

// // IronRDP browser integration via WASM (client-side RDP). Rendered by page.tsx
// // when the user picks "Client-side RDP". Requires (1) the ironrdp-web WASM
// // package built via wasm-pack and (2) the relay's /ironrdp RDCleanPath endpoint.
// "use client";
//
// import { useEffect, useRef } from "react";
//
// /**
//  * IronRDP desktop canvas — full RDP protocol decoded natively in the browser via WASM.
//  *
//  * Uses the RDCleanPath protocol over WebSocket to the Go relay's /ironrdp endpoint.
//  * The relay handles TLS termination and relays raw RDP traffic. Authentication
//  * happens entirely client-side in WASM — credentials never leave the browser.
//  */
//
// interface IronRdpDesktopProps {
//   /** WebSocket URL for the /ironrdp relay endpoint */
//   wsUrl: string;
//   /** JWS token — sent as auth_token for RDCleanPath proxy_auth */
//   token: string;
//   /** RDP destination host (e.g. "10.1.2.3") */
//   host: string;
//   /** RDP destination port (default 3389) */
//   port?: number;
//   /** Windows username for RDP auth */
//   username: string;
//   /** Windows password for RDP auth */
//   password: string;
//   /** Optional Windows domain */
//   domain?: string;
//   /** Enable EGFX RemoteFX Progressive decode (client-side debug toggle) */
//   enableProgressive?: boolean;
//   /** Called when the session ends normally */
//   onDisconnect?: () => void;
//   /** Called on connection error with a human-readable message */
//   onError?: (message: string) => void;
// }
//
// // DOM KeyboardEvent.code → RDP PS/2 Set-1 scancode. Extended keys carry 0xE000
// // (the WASM's Scancode::from_u16 treats `scancode & 0xE000 == 0xE000` as extended).
// const SCANCODES: Record<string, number> = {
//   Escape: 0x01,
//   Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06,
//   Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a, Digit0: 0x0b,
//   Minus: 0x0c, Equal: 0x0d, Backspace: 0x0e, Tab: 0x0f,
//   KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15,
//   KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19,
//   BracketLeft: 0x1a, BracketRight: 0x1b, Enter: 0x1c, ControlLeft: 0x1d,
//   KeyA: 0x1e, KeyS: 0x1f, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23,
//   KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29,
//   ShiftLeft: 0x2a, Backslash: 0x2b,
//   KeyZ: 0x2c, KeyX: 0x2d, KeyC: 0x2e, KeyV: 0x2f, KeyB: 0x30, KeyN: 0x31, KeyM: 0x32,
//   Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36,
//   NumpadMultiply: 0x37, AltLeft: 0x38, Space: 0x39, CapsLock: 0x3a,
//   F1: 0x3b, F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41, F8: 0x42,
//   F9: 0x43, F10: 0x44, NumLock: 0x45, ScrollLock: 0x46,
//   Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4a,
//   Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d, NumpadAdd: 0x4e,
//   Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51, Numpad0: 0x52, NumpadDecimal: 0x53,
//   IntlBackslash: 0x56, F11: 0x57, F12: 0x58,
//   // Extended (0xE000 | code)
//   NumpadEnter: 0xe01c, ControlRight: 0xe01d, NumpadDivide: 0xe035, AltRight: 0xe038,
//   Home: 0xe047, ArrowUp: 0xe048, PageUp: 0xe049, ArrowLeft: 0xe04b, ArrowRight: 0xe04d,
//   End: 0xe04f, ArrowDown: 0xe050, PageDown: 0xe051, Insert: 0xe052, Delete: 0xe053,
//   MetaLeft: 0xe05b, MetaRight: 0xe05c, ContextMenu: 0xe05d, PrintScreen: 0xe037,
// };
//
// export default function IronRdpDesktop({
//   wsUrl,
//   token,
//   host,
//   port = 3389,
//   username,
//   password,
//   domain,
//   enableProgressive,
//   onDisconnect,
//   onError,
// }: IronRdpDesktopProps) {
//   const canvasRef = useRef<HTMLCanvasElement>(null);
//   // eslint-disable-next-line @typescript-eslint/no-explicit-any
//   const sessionRef = useRef<any>(null);
//
//   const onDisconnectRef = useRef(onDisconnect);
//   const onErrorRef = useRef(onError);
//   useEffect(() => { onDisconnectRef.current = onDisconnect; }, [onDisconnect]);
//   useEffect(() => { onErrorRef.current = onError; }, [onError]);
//
//   useEffect(() => {
//     if (!canvasRef.current) return;
//
//     let mounted = true;
//     let inputAbort: AbortController | null = null;
//
//     console.log("[IronRDP] Loading WASM module...");
//
//     import("ironrdp-web").then(async (mod) => {
//       if (!mounted || !canvasRef.current) return;
//
//       console.log("[IronRDP] Module loaded, initializing...");
//
//       try {
//         // Initialize WASM (logging, panic hooks)
//         mod.setup("info");
//       } catch {
//         // setup() may throw if called twice — safe to ignore
//       }
//
//       try {
//         const { SessionBuilder, DesktopSize, Extension } = mod;
//
//         // Size canvas to container
//         const container = canvasRef.current.parentElement;
//         const width = container?.clientWidth ?? 1920;
//         const height = container?.clientHeight ?? 1080;
//         canvasRef.current.width = width;
//         canvasRef.current.height = height;
//
//         const destination = `${host}:${port}`;
//
//         // Build WebSocket URL for the proxy — IronRDP opens WS internally,
//         // we just provide the URL (no ?token= needed, token goes in RDCleanPath)
//         const proxyWsUrl = wsUrl.replace(/\/+$/, "");
//
//         console.log(`[IronRDP] Connecting to ${destination} via ${proxyWsUrl.substring(0, 60)}...`);
//
//         // Cursor style callback — IronRDP calls this to update the browser cursor
//         const cursorCallback = (
//           kind: string,
//           data: string | undefined,
//           hotspotX: number | undefined,
//           hotspotY: number | undefined,
//         ) => {
//           if (!canvasRef.current) return;
//           if (kind === "default") {
//             canvasRef.current.style.cursor = "default";
//           } else if (kind === "hidden" || kind === "none") {
//             canvasRef.current.style.cursor = "none";
//           } else if (kind === "url" && data) {
//             canvasRef.current.style.cursor = `url(${data}) ${hotspotX ?? 0} ${hotspotY ?? 0}, auto`;
//           }
//         };
//
//         const builder = new SessionBuilder()
//           .username(username)
//           .password(password)
//           .destination(destination)
//           .proxyAddress(proxyWsUrl)
//           .authToken(token)
//           .desktopSize(new DesktopSize(width, height))
//           .renderCanvas(canvasRef.current)
//           .setCursorStyleCallback(
//             cursorCallback as unknown as Parameters<
//               InstanceType<typeof SessionBuilder>["setCursorStyleCallback"]
//             >[0]
//           )
//           .setCursorStyleCallbackContext(null);
//
//         if (domain) {
//           builder.serverDomain(domain);
//         }
//
//         // Runtime EGFX progressive toggle (debug). Routed through the WASM extension()
//         // channel; default off uses the proven legacy graphics path.
//         builder.extension(new Extension("enable_progressive", !!enableProgressive));
//
//         console.log(`[IronRDP] SessionBuilder configured (progressive=${!!enableProgressive}), connecting...`);
//         const session = await builder.connect();
//
//         if (!mounted) {
//           try { session.shutdown(); } catch { /* cleanup */ }
//           return;
//         }
//
//         sessionRef.current = session;
//         console.log("[IronRDP] Connected, starting session...");
//
//         // ── Input forwarding ──────────────────────────────────────────────
//         // The session renders the framebuffer but does NOT capture input — we
//         // translate DOM mouse/keyboard events into IronRDP DeviceEvents and
//         // applyInputs(). Listeners are torn down via inputAbort on cleanup.
//         const canvas = canvasRef.current!;
//         inputAbort = new AbortController();
//         const sig = inputAbort.signal;
//
//         const send = (events: Array<ReturnType<typeof mod.DeviceEvent.mouseMove>>) => {
//           const s = sessionRef.current;
//           if (!s) return;
//           try {
//             const tx = new mod.InputTransaction();
//             events.forEach((ev) => tx.addEvent(ev));
//             s.applyInputs(tx);
//           } catch { /* session closing */ }
//         };
//
//         // DOM pixel coords → remote desktop coords (handles CSS scaling).
//         const toRemote = (e: MouseEvent) => {
//           const rect = canvas.getBoundingClientRect();
//           const sx = rect.width > 0 ? canvas.width / rect.width : 1;
//           const sy = rect.height > 0 ? canvas.height / rect.height : 1;
//           const x = Math.min(canvas.width - 1, Math.max(0, Math.round((e.clientX - rect.left) * sx)));
//           const y = Math.min(canvas.height - 1, Math.max(0, Math.round((e.clientY - rect.top) * sy)));
//           return { x, y };
//         };
//
//         canvas.addEventListener("mousemove", (e) => {
//           const { x, y } = toRemote(e);
//           send([mod.DeviceEvent.mouseMove(x, y)]);
//         }, { signal: sig });
//
//         canvas.addEventListener("mousedown", (e) => {
//           e.preventDefault();
//           canvas.focus();
//           const { x, y } = toRemote(e);
//           send([mod.DeviceEvent.mouseMove(x, y), mod.DeviceEvent.mouseButtonPressed(e.button)]);
//         }, { signal: sig });
//
//         // Release on window so a release outside the canvas still registers.
//         window.addEventListener("mouseup", (e) => {
//           send([mod.DeviceEvent.mouseButtonReleased(e.button)]);
//         }, { signal: sig });
//
//         // Right-click goes to the remote, not the browser context menu.
//         canvas.addEventListener("contextmenu", (e) => e.preventDefault(), { signal: sig });
//
//         canvas.addEventListener("wheel", (e) => {
//           e.preventDefault();
//           const unit = e.deltaMode === 1 ? mod.RotationUnit.Line
//             : e.deltaMode === 2 ? mod.RotationUnit.Page
//             : mod.RotationUnit.Pixel;
//           const evs: Array<ReturnType<typeof mod.DeviceEvent.mouseMove>> = [];
//           if (e.deltaY !== 0) evs.push(mod.DeviceEvent.wheelRotations(true, Math.round(-e.deltaY), unit));
//           if (e.deltaX !== 0) evs.push(mod.DeviceEvent.wheelRotations(false, Math.round(-e.deltaX), unit));
//           if (evs.length) send(evs);
//         }, { signal: sig, passive: false });
//
//         const onKey = (e: KeyboardEvent, pressed: boolean) => {
//           const sc = SCANCODES[e.code];
//           if (sc === undefined) return;
//           e.preventDefault();
//           send([pressed ? mod.DeviceEvent.keyPressed(sc) : mod.DeviceEvent.keyReleased(sc)]);
//         };
//         canvas.addEventListener("keydown", (e) => onKey(e, true), { signal: sig });
//         canvas.addEventListener("keyup", (e) => onKey(e, false), { signal: sig });
//
//         canvas.focus();
//         // ──────────────────────────────────────────────────────────────────
//
//         // Run the session — this promise resolves when the session ends
//         const termInfo = await session.run();
//         console.log(`[IronRDP] Session ended: ${termInfo.reason()}`);
//
//         if (mounted) {
//           onDisconnectRef.current?.();
//         }
//       } catch (err) {
//         // ironrdp-web throws a #[wasm_bindgen] IronError struct. It prints as `{}`
//         // in the console because its data lives behind methods (kind()/backtrace()),
//         // not enumerable properties. Pull those out explicitly — and FIRST, before
//         // the wasm object can be freed, or the methods throw a null-ptr error.
//         const e = err as { message?: unknown; kind?: () => number; backtrace?: () => string } | null;
//         let kindNum: number | undefined;
//         let backtrace = "";
//         try { if (e && typeof e.kind === "function") kindNum = e.kind(); } catch { /* wasm freed */ }
//         try { if (e && typeof e.backtrace === "function") backtrace = e.backtrace(); } catch { /* wasm freed */ }
//
//         const KIND_NAMES = ["General", "WrongPassword", "LogonFailure", "AccessDenied", "RDCleanPath", "ProxyConnect", "NegotiationFailure"];
//         const kindName = kindNum !== undefined ? (KIND_NAMES[kindNum] ?? `Unknown(${kindNum})`) : "n/a";
//         const fallback = typeof err === "string" ? err
//           : (e && typeof e.message === "string") ? e.message
//           : (() => { try { return JSON.stringify(err, Object.getOwnPropertyNames(err as object)); } catch { return String(err); } })();
//
//         console.error(`[IronRDP] connect failed — kind=${kindName} backtrace=${backtrace || fallback}`);
//         if (!mounted) return;
//
//         // Map error kind → generic user-facing message (details stay console-side).
//         let message = "RDP connection failed.";
//         switch (kindNum) {
//           case 1: // WrongPassword
//           case 2: // LogonFailure
//             message = "Authentication failed — check your username and password."; break;
//           case 3: // AccessDenied
//             message = "Access denied — your account may not have RDP access."; break;
//           case 5: // ProxyConnect
//             message = "Could not connect to the relay server."; break;
//           case 6: // NegotiationFailure
//             message = "RDP negotiation failed — the server may not support the required protocol."; break;
//           case 4: // RDCleanPath
//             message = "Relay error during connection setup."; break;
//         }
//
//         onErrorRef.current?.(message);
//       }
//     }).catch((err) => {
//       if (!mounted) return;
//       console.error(`[IronRDP] Failed to load WASM module: ${String(err)}`);
//       onErrorRef.current?.("Failed to load RDP client. The WASM module may not be built yet.");
//     });
//
//     return () => {
//       mounted = false;
//       inputAbort?.abort(); // remove all input listeners
//       if (sessionRef.current) {
//         try { sessionRef.current.shutdown(); } catch { /* best-effort */ }
//         sessionRef.current = null;
//       }
//     };
//   }, [wsUrl, token, host, port, username, password, domain, enableProgressive]);
//
//   // NOTE: We intentionally do NOT resize the remote on browser-window resize.
//   // The canvas keeps its connect-time pixel resolution and is scaled by CSS
//   // (`w-full h-full`). Mutating `canvas.width`/`height` wipes the pixel buffer, and
//   // a `session.resize()` triggers a server `reset_graphics` that only repaints
//   // incrementally — so static regions would go black until they next change. Fixed
//   // remote resolution + CSS scaling keeps the surface intact while the window resizes.
//   // (Dynamic resolution can return once we re-blit the persistent surface on resize.)
//
//   return (
//     <div className="flex-1 w-full bg-black overflow-hidden">
//       <canvas
//         ref={canvasRef}
//         className="w-full h-full"
//         tabIndex={0}
//       />
//     </div>
//   );
// }
