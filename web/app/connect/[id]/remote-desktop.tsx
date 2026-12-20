"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { Mic, MicOff } from "lucide-react";
import {
  TUNNEL_GUAC_CLIPBOARD_MAX_TEXT_CHARS,
  TUNNEL_GUAC_CLIPBOARD_MAX_IMAGE_BYTES,
  TUNNEL_GUAC_CLIPBOARD_CHUNK_CHARS,
} from "@/lib/tunnel-limits";

/**
 * Remote desktop canvas component powered by guacamole-common-js.
 *
 * Uses a WebSocket tunnel to guacamole-lite, which proxies to guacd.
 * Renders the remote desktop into a native canvas element with full
 * keyboard + mouse input forwarding.
 */

interface RemoteDesktopProps {
  /** guacamole-lite WebSocket URL (e.g. ws://host:8080) */
  wsUrl: string;
  /** Encrypted connection token */
  token: string;
  /** Called when the connection is closed (by server or error) */
  onDisconnect?: () => void;
  /** Called on connection error with a human-readable message */
  onError?: (message: string) => void;
  /** Called once the session is fully connected (guac state CONNECTED) */
  onReady?: () => void;
}

// Guacamole status code mapping
const STATUS_MESSAGES: Record<number, string> = {
  0x0200: "The remote desktop session has ended.",
  0x0201: "The server is busy. Please try again later.",
  0x0202: "The upstream server is not responding.",
  0x0205: "Session timed out due to inactivity.",
  0x0301: "Authentication failed — check your username and password.",
  0x0303: "Access denied — your account may be locked, disabled, or the password expired.",
  0x0308: "The connection was closed by the remote server.",
  0x0309: "The session has been disconnected.",
};

export default function RemoteDesktop({
  wsUrl,
  token,
  onDisconnect,
  onError,
  onReady,
}: RemoteDesktopProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Perf HUD (toggle Ctrl+Alt+Shift+P): live network/server/client metrics for
  // diagnosing glitches. Text updated imperatively via ref to avoid re-renders.
  const hudRef = useRef<HTMLDivElement>(null);
  const [showHud, setShowHud] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const guacRef = useRef<{ client: any; keyboard: any; mouse: any; resizeHandler: (() => void) | null; clipboardHandler: (() => void) | null; audioUnlock: (() => void) | null }>({
    client: null, keyboard: null, mouse: null, resizeHandler: null, clipboardHandler: null, audioUnlock: null,
  });
  // Hold the loaded Guacamole module so the mic toggle (outside the effect) can
  // use its writer/audio APIs.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const guacModRef = useRef<any>(null);

  // Mic (client→server audio input). Privacy: OFF by default. We own the
  // MediaStream + Web Audio nodes (rather than guacamole-common-js's
  // RawAudioRecorder, which never releases the mic) so toggling off genuinely
  // stops the hardware track.
  const micRef = useRef<{
    media: MediaStream;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    source: any; processor: any; stream: any;
  } | null>(null);
  const [micOn, setMicOn] = useState(false);
  const [micBusy, setMicBusy] = useState(false);

  // Store callbacks in refs so they never trigger effect re-runs.
  // Parent re-renders (e.g. NextAuth session refetch on tab switch)
  // create new function references — without refs, the effect would
  // tear down and reconnect the entire Guacamole session.
  const onDisconnectRef = useRef(onDisconnect);
  const onErrorRef = useRef(onError);
  const onReadyRef = useRef(onReady);
  useEffect(() => { onDisconnectRef.current = onDisconnect; }, [onDisconnect]);
  useEffect(() => { onErrorRef.current = onError; }, [onError]);
  useEffect(() => { onReadyRef.current = onReady; }, [onReady]);

  // Stop mic capture and RELEASE the hardware track. Safe to call when off.
  const disableMic = useCallback(() => {
    const m = micRef.current;
    micRef.current = null;
    if (m) {
      try { if (m.processor) m.processor.onaudioprocess = null; } catch { /* noop */ }
      try { m.source?.disconnect(); } catch { /* noop */ }
      try { m.processor?.disconnect(); } catch { /* noop */ }
      // Releasing the tracks is what turns the OS mic indicator off.
      try { m.media.getTracks().forEach((t) => t.stop()); } catch { /* noop */ }
      try { m.stream?.sendEnd(); } catch { /* noop */ }
    }
    setMicOn(false);
  }, []);

  // Request mic permission and stream PCM to the remote over a Guacamole audio
  // input stream. We capture/convert ourselves (float32 → 16-bit PCM) at the
  // AudioContext's native rate so no resampling is needed.
  const enableMic = useCallback(async () => {
    const Guacamole = guacModRef.current;
    const client = guacRef.current.client;
    if (!Guacamole || !client || micRef.current) return;
    setMicBusy(true);
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const ctx = Guacamole.AudioContextFactory.getAudioContext();
      if (ctx.state === "suspended") { try { await ctx.resume(); } catch { /* noop */ } }

      // channels=1 (mono mic); rate matches ctx to avoid resampling.
      const mimetype = `audio/L16;rate=${Math.round(ctx.sampleRate)},channels=1`;
      const stream = client.createAudioStream(mimetype);
      const writer = new Guacamole.ArrayBufferWriter(stream);

      const source = ctx.createMediaStreamSource(media);
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (e: { inputBuffer: { getChannelData: (i: number) => Float32Array } }) => {
        const input = e.inputBuffer.getChannelData(0);
        const pcm = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        writer.sendData(pcm.buffer);
      };
      source.connect(processor);
      // ScriptProcessor only fires when connected to a destination; its output
      // buffer is left silent, so this does NOT echo the mic to the speakers.
      processor.connect(ctx.destination);

      micRef.current = { media, source, processor, stream };
      setMicOn(true);
    } catch (err) {
      // Permission denied / no device — stay off, never surface specifics.
      console.warn(`[Guacamole] mic enable failed: ${String(err)}`);
      disableMic();
    } finally {
      setMicBusy(false);
    }
  }, [disableMic]);

  const toggleMic = useCallback(() => {
    if (micRef.current) disableMic();
    else void enableMic();
  }, [enableMic, disableMic]);

  // Always release the mic when the component goes away.
  useEffect(() => () => disableMic(), [disableMic]);

  useEffect(() => {
    if (!containerRef.current) return;

    let mounted = true;
    // Once guacd reports an error (e.g. wrong password → 0x0301), the client
    // immediately disconnects too. Without this flag the trailing DISCONNECTED
    // state would call onDisconnect (closeTab) and clobber the error screen.
    let errored = false;
    let hudTimer: ReturnType<typeof setInterval> | null = null;

    // Toggle the perf HUD WITHOUT leaking the chord into the RDP session:
    // capture-phase + stopImmediatePropagation intercepts it before
    // Guacamole.Keyboard (attached to `document`) can forward it to the remote.
    const onHudToggle = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && e.shiftKey && e.code === "KeyP") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setShowHud((v) => !v);
      }
    };
    window.addEventListener("keydown", onHudToggle, true);

    // Dynamic import to avoid SSR (guacamole-common-js uses browser APIs)
    import("guacamole-common-js").then((mod) => {
      const Guacamole = mod.default || mod;
      guacModRef.current = Guacamole;
      if (!mounted || !containerRef.current) return;

      // Speaker audio: guacamole-common-js auto-plays the server's audio stream
      // (RawAudioPlayer) — no handler needed. But the Web Audio context starts
      // SUSPENDED under the browser autoplay policy, leaving playback silent.
      const resumeAudio = () => {
        try { Guacamole.AudioContextFactory.getAudioContext()?.resume?.(); }
        catch (err) { console.warn(`[Guacamole] audio context resume failed: ${String(err)}`); }
      };
      // First attempt now — only works if we're still inside the Connect-click
      // gesture (usually we're not, since the dynamic import is async).
      resumeAudio();
      // Reliable path: resume on the first real interaction with the session
      // (a click/keypress is a valid user gesture), then detach. This is what
      // actually unlocks audio after connect. Capture-phase + window so it fires
      // ahead of Guacamole's own mouse/keyboard handlers.
      const audioUnlock = () => {
        resumeAudio();
        window.removeEventListener("pointerdown", audioUnlock, true);
        window.removeEventListener("keydown", audioUnlock, true);
        guacRef.current.audioUnlock = null;
      };
      window.addEventListener("pointerdown", audioUnlock, true);
      window.addEventListener("keydown", audioUnlock, true);
      guacRef.current.audioUnlock = audioUnlock;

      const tunnelBase = wsUrl.replace(/\/+$/, "");
      const tunnel = new Guacamole.WebSocketTunnel(tunnelBase);
      const client = new Guacamole.Client(tunnel);
      guacRef.current.client = client;

      // Append the display canvas to our container.
      // We rely on the browser's native cursor (full size, zero latency) and
      // hide Guacamole's software cursor below — otherwise both render at once
      // and you see a "double cursor".
      const displayElement = client.getDisplay().getElement();
      containerRef.current.appendChild(displayElement);

      // Diagnostic: confirms guacd is actually streaming speaker audio to us,
      // AND whether the AudioContext is live at that moment. Returning undefined
      // lets the built-in RawAudioPlayer handle playback. Three outcomes:
      //   • never logs            → audio isn't reaching the browser at all
      //                             (guacd build / Windows audio service / redirection)
      //   • logs, state=suspended → stream is fine but autoplay-gated → silent
      //                             until a user gesture resumes the context
      //   • logs, state=running   → audio should be audible; if not, it's the
      //                             remote (no sound playing / device) or format
      client.onaudio = (_stream: unknown, mimetype: string) => {
        const ctx = Guacamole.AudioContextFactory.getAudioContext();
        console.log(
          `[Guacamole] speaker audio stream opened: ${mimetype} (AudioContext state=${ctx?.state ?? "none"}, rate=${ctx?.sampleRate ?? "?"})`,
        );
        // Belt-and-suspenders: if the user has already interacted with the page,
        // resume() here unsticks playback even if the stream opened before the
        // first gesture handler fired. If no gesture yet, this rejects harmlessly
        // and the pointerdown/keydown unlock below still covers it.
        if (ctx?.state === "suspended") {
          ctx.resume().then(
            () => console.log("[Guacamole] AudioContext resumed at audio-stream open"),
            (err) => console.warn(`[Guacamole] AudioContext resume needs a user gesture: ${String(err)}`),
          );
        }
        return undefined;
      };

      // Handle state changes
      client.onstatechange = (state: number) => {
        if (!mounted) return;
        // State 3 = CONNECTED — the session is live; reveal the canvas.
        if (state === 3) {
          onReadyRef.current?.();
        }
        // State 5 = DISCONNECTED. Skip when an error already fired, otherwise
        // an auth-failure disconnect would close the tab instead of showing it.
        else if (state === 5 && !errored) {
          onDisconnectRef.current?.();
        }
      };

      // Handle errors (guacd "error" instruction — e.g. wrong RDP password)
      client.onerror = (error: { code?: number; message?: string }) => {
        if (!mounted) return;
        errored = true;
        const code = error?.code ?? 0;
        const msg = STATUS_MESSAGES[code] ?? error?.message ?? "Connection error";
        console.error(`[Guacamole] Client error: code=${code} ${error?.message ?? msg}`);
        onErrorRef.current?.(msg);
      };

      // Handle tunnel errors
      tunnel.onerror = (status: { code?: number; message?: string }) => {
        if (!mounted) return;
        errored = true;
        const code = status?.code ?? 0;
        const msg =
          STATUS_MESSAGES[code] ??
          status?.message ??
          "Connection to the remote desktop failed.";
        console.error(`[Guacamole] Tunnel error: code=${code} ${msg}`);
        onErrorRef.current?.(msg);
      };

      // Keyboard input — attached to `document`, MUST be cleaned up or it
      // swallows all keystrokes even after the component unmounts.
      const keyboard = new Guacamole.Keyboard(document);
      keyboard.onkeydown = (keysym: number) => {
        client.sendKeyEvent(1, keysym);
      };
      keyboard.onkeyup = (keysym: number) => {
        client.sendKeyEvent(0, keysym);
      };
      guacRef.current.keyboard = keyboard;

      // Scale the display to fit the container, maintaining aspect ratio
      const display = client.getDisplay();

      // Hide Guacamole's software cursor so only the browser's native pointer
      // shows. guacd re-shows the software cursor on every "mouse" instruction,
      // so wrap showCursor to keep it permanently hidden (calling with `false`
      // detaches the cursor layer; ignoring `true` stops it being re-attached).
      const origShowCursor = display.showCursor.bind(display);
      display.showCursor = () => origShowCursor(false);
      display.showCursor(false);

      // Mouse input — coordinates must be unscaled because display.scale()
      // applies a CSS transform, but Mouse reports in the visual (scaled) space.
      // IMPORTANT: do NOT mutate mouseState — it's Guacamole.Mouse's internal
      // object. Mutating it corrupts position tracking for subsequent events.
      const mouse = new Guacamole.Mouse(displayElement);
      const sendMouse = (mouseState: { x: number; y: number; left: boolean; middle: boolean; right: boolean; up: boolean; down: boolean }) => {
        const scale = display.getScale();
        const s = (scale && scale !== 1) ? scale : 1;
        client.sendMouseState({
          x: mouseState.x / s,
          y: mouseState.y / s,
          left: mouseState.left,
          middle: mouseState.middle,
          right: mouseState.right,
          up: mouseState.up,
          down: mouseState.down,
        });
      };
      mouse.onmousedown = sendMouse;
      mouse.onmouseup = sendMouse;
      mouse.onmousemove = sendMouse;
      guacRef.current.mouse = mouse;
      const scaleDisplay = () => {
        if (!containerRef.current) return;
        const cw = containerRef.current.clientWidth;
        const ch = containerRef.current.clientHeight;
        const dw = display.getWidth();
        const dh = display.getHeight();
        if (cw > 0 && ch > 0 && dw > 0 && dh > 0) {
          const scale = Math.min(cw / dw, ch / dh);
          display.scale(scale);
        }
      };

      // Re-scale whenever the remote desktop resolution changes
      display.onresize = scaleDisplay;

      // Handle window resize — re-scale display to fit
      const handleResize = () => {
        scaleDisplay();
      };
      guacRef.current.resizeHandler = handleResize;

      window.addEventListener("resize", handleResize);

      // ---------------------------------------------------------------------
      // Clipboard sync (text + images only — no file transfer)
      // ---------------------------------------------------------------------
      // `lastSig` dedupes both directions so remote→local→remote can't loop.
      // For text the signature is the text itself; for images it's type+size.
      let lastSig = "";

      // Remote → local: remote clipboard changed → write to browser clipboard.
      // Best-effort: the async Clipboard API needs the doc focused + permission;
      // failures are logged, never surfaced to the user.
      client.onclipboard = (stream: { sendAck?: (msg: string, code: number) => void }, mimetype: string) => {
        if (mimetype === "text/plain" || mimetype.indexOf("text/") === 0) {
          const reader = new Guacamole.StringReader(stream);
          let text = "";
          reader.ontext = (t: string) => {
            if (text.length < TUNNEL_GUAC_CLIPBOARD_MAX_TEXT_CHARS) text += t;
          };
          reader.onend = () => {
            lastSig = "text:" + text;
            navigator.clipboard?.writeText(text).catch((err) => {
              console.warn(`[Guacamole] clipboard writeText failed: ${String(err)}`);
            });
          };
        } else if (mimetype.indexOf("image/") === 0) {
          const reader = new Guacamole.BlobReader(stream, mimetype);
          reader.onend = () => {
            const blob: Blob = reader.getBlob();
            if (blob.size > TUNNEL_GUAC_CLIPBOARD_MAX_IMAGE_BYTES) return;
            lastSig = `image:${blob.type}:${blob.size}`;
            try {
              navigator.clipboard
                ?.write?.([new ClipboardItem({ [blob.type]: blob })])
                .catch((err) => console.warn(`[Guacamole] clipboard write(image) failed: ${String(err)}`));
            } catch (err) {
              console.warn(`[Guacamole] ClipboardItem unsupported: ${String(err)}`);
            }
          };
        } else {
          // Files / unsupported types: refuse the stream so guacd stops sending.
          stream.sendAck?.("Unsupported clipboard type", 0x0100);
        }
      };

      // Local → remote: push browser clipboard to the remote on window focus,
      // so a subsequent Ctrl+V inside the session pastes the synced content.
      // NOTE: we can't use a "paste" event — Guacamole.Keyboard preventDefaults
      // Ctrl+V, so the browser never fires one. Focus-sync is the reliable path.
      const sendText = (text: string) => {
        const clipped = text.length > TUNNEL_GUAC_CLIPBOARD_MAX_TEXT_CHARS
          ? text.slice(0, TUNNEL_GUAC_CLIPBOARD_MAX_TEXT_CHARS)
          : text;
        const sig = "text:" + clipped;
        if (!clipped || sig === lastSig) return;
        lastSig = sig;
        const stream = client.createClipboardStream("text/plain");
        const writer = new Guacamole.StringWriter(stream);
        for (let i = 0; i < clipped.length; i += TUNNEL_GUAC_CLIPBOARD_CHUNK_CHARS) {
          writer.sendText(clipped.substring(i, i + TUNNEL_GUAC_CLIPBOARD_CHUNK_CHARS));
        }
        writer.sendEnd();
      };

      const sendImage = (blob: Blob) => {
        if (blob.size > TUNNEL_GUAC_CLIPBOARD_MAX_IMAGE_BYTES) return;
        const sig = `image:${blob.type}:${blob.size}`;
        if (sig === lastSig) return;
        lastSig = sig;
        const stream = client.createClipboardStream(blob.type);
        const writer = new Guacamole.BlobWriter(stream);
        writer.oncomplete = () => writer.sendEnd();
        writer.sendBlob(blob);
      };

      const syncLocalClipboard = async () => {
        if (!navigator.clipboard) return;
        try {
          // Single read() covers text + images (image wins if present); fall
          // back to readText() on browsers without the richer read() API.
          if (navigator.clipboard.read) {
            const items = await navigator.clipboard.read();
            for (const item of items) {
              const imageType = item.types.find((t) => t.indexOf("image/") === 0);
              if (imageType) {
                sendImage(await item.getType(imageType));
                return;
              }
            }
            for (const item of items) {
              if (item.types.includes("text/plain")) {
                sendText(await (await item.getType("text/plain")).text());
                return;
              }
            }
            return;
          }
          sendText(await navigator.clipboard.readText());
        } catch (err) {
          // NotAllowedError (no permission / not focused) is expected; ignore.
          console.warn(`[Guacamole] clipboard read failed: ${String(err)}`);
        }
      };

      const handleFocus = () => { void syncLocalClipboard(); };
      window.addEventListener("focus", handleFocus);
      guacRef.current.clipboardHandler = handleFocus;

      // ---------------------------------------------------------------------
      // Perf HUD instrumentation — attribute glitches to a cause.
      // We wrap the tunnel's instruction dispatch (ALL server→client traffic
      // flows through it) and report, per second:
      //   fps  = guacd "sync" frames delivered (server frame-production rate)
      //   KB/s = decoded instruction volume inbound (bandwidth proxy)
      //   gap  = longest silence between frames this second (worst stall = glitch)
      //   jit  = frame-interval jitter, max-min (network instability)
      //   draw = ms/s the browser spent running draw ops (client CPU cost)
      // Read the COMBO to localize pain: high gap+jit = network; high gap +
      // low jit + bytes→0 = server/encoder starved (host contention — cross-check
      // the agent host metrics); high draw = this browser is the bottleneck.
      // guacd decodes server-side, so true encode time is NOT visible here.
      // Numbers only — never hostnames/tokens.
      const perf = { frames: 0, bytes: 0, drawMs: 0, lastSync: 0, minGap: Infinity, maxGap: 0 };
      const tunnelDispatch = tunnel.oninstruction;
      tunnel.oninstruction = (opcode: string, params: string[]) => {
        const t0 = performance.now();
        let sz = opcode.length + 1;
        for (let i = 0; i < params.length; i++) sz += params[i].length + 1;
        perf.bytes += sz;
        if (opcode === "sync") {
          perf.frames++;
          if (perf.lastSync) {
            const gap = t0 - perf.lastSync;
            if (gap > perf.maxGap) perf.maxGap = gap;
            if (gap < perf.minGap) perf.minGap = gap;
          }
          perf.lastSync = t0;
        }
        tunnelDispatch?.(opcode, params); // run Guacamole's real handler (paints)
        perf.drawMs += performance.now() - t0;
      };
      hudTimer = setInterval(() => {
        if (hudRef.current) {
          const jit = (perf.maxGap && perf.minGap !== Infinity) ? perf.maxGap - perf.minGap : 0;
          hudRef.current.textContent =
            `${perf.frames} fps · ${(perf.bytes / 1024).toFixed(0)} KB/s · gap ${perf.maxGap.toFixed(0)}ms · jit ${jit.toFixed(0)}ms · draw ${perf.drawMs.toFixed(0)} ms/s`;
        }
        perf.frames = 0; perf.bytes = 0; perf.drawMs = 0; perf.maxGap = 0; perf.minGap = Infinity;
      }, 1000);

      // Connect — token is passed as the data arg so WebSocketTunnel builds
      // the URL as: tunnelBase + "?" + "token=<JWE>"
      client.connect("token=" + encodeURIComponent(token));

      // Scale after a brief delay for the display to initialize
      setTimeout(scaleDisplay, 200);
    });

    // Cleanup runs synchronously on unmount
    return () => {
      mounted = false;
      if (hudTimer) { clearInterval(hudTimer); hudTimer = null; }
      window.removeEventListener("keydown", onHudToggle, true);
      const g = guacRef.current;
      if (g.resizeHandler) {
        window.removeEventListener("resize", g.resizeHandler);
        g.resizeHandler = null;
      }
      if (g.clipboardHandler) {
        window.removeEventListener("focus", g.clipboardHandler);
        g.clipboardHandler = null;
      }
      if (g.audioUnlock) {
        window.removeEventListener("pointerdown", g.audioUnlock, true);
        window.removeEventListener("keydown", g.audioUnlock, true);
        g.audioUnlock = null;
      }
      if (g.keyboard) {
        g.keyboard.onkeydown = null;
        g.keyboard.onkeyup = null;
        g.keyboard = null;
      }
      if (g.mouse) {
        g.mouse.onmousedown = null;
        g.mouse.onmouseup = null;
        g.mouse.onmousemove = null;
        g.mouse = null;
      }
      if (g.client) {
        try { g.client.onclipboard = null; } catch { /* best-effort */ }
        try { g.client.onaudio = null; } catch { /* best-effort */ }
        try { g.client.disconnect(); } catch { /* best-effort */ }
        g.client = null;
      }
    };
  }, [wsUrl, token]); // Only reconnect when URL or token actually change

  return (
    <div className="relative flex-1 w-full bg-black overflow-hidden flex items-center justify-center">
      <div
        ref={containerRef}
        className="w-full h-full overflow-hidden flex items-center justify-center"
      />
      {/* Perf HUD — numbers only; toggle with Ctrl+Alt+Shift+P (default off). */}
      {showHud && (
        <div
          ref={hudRef}
          style={{ position: "absolute", top: 4, left: 4, zIndex: 50, font: "12px monospace", color: "#0f0", background: "rgba(0,0,0,0.65)", padding: "2px 6px", borderRadius: 3, pointerEvents: "none" }}
        >
          perf…
        </div>
      )}
      {/* Mic toggle — default OFF; toggling off releases the hardware mic. */}
      <button
        type="button"
        onClick={toggleMic}
        disabled={micBusy}
        title={micOn ? "Mute microphone" : "Enable microphone"}
        aria-pressed={micOn}
        className={`absolute right-3 top-3 grid h-9 w-9 place-items-center rounded-full border shadow-[var(--shadow-sm)] transition-colors disabled:opacity-50 ${
          micOn
            ? "border-ocean bg-ocean text-white"
            : "border-border bg-card/90 text-muted-foreground hover:text-foreground"
        }`}
      >
        {micOn ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
      </button>
    </div>
  );
}
