"use client";

/**
 * WASM desktop canvas — FreeRDP RemoteFX/Progressive + ClearCodec decoded
 * client-side in WebAssembly. Talks to the bridge (native FreeRDP on the DMZ)
 * over a WebSocket that streams encoded GFX tiles + audio; input + mic flow back.
 *
 * This is the "client-side decode for RemoteFX fidelity" route — additive,
 * independent of the guacd route.
 *
 * NOTE: the decoder at /wasm-rdp2/ is a single-threaded build — no
 * SharedArrayBuffer, so NO COOP/COEP headers are needed (and none are set;
 * cross-origin isolation broke Next dev-mode chunk loading).
 */
import { useEffect, useRef } from "react";
import {
  WASM_CLIPBOARD_MAX_BYTES,
  WASM_CLIPBOARD_PASTE_WAIT_MS,
  WASM_CLIPBOARD_KEY_DELAY_MS,
} from "@/lib/tunnel-limits";

interface WasmDesktopProps {
  /** WebSocket URL to the bridge (dev: the fanout; prod: relay /bridge endpoint). */
  wsUrl: string;
  /** Signed JWE the bridge decrypts for the target host + creds (rides as ?token=). */
  token?: string;
  width?: number;
  height?: number;
  onDisconnect?: () => void;
  onError?: (msg: string) => void;
}

// Emscripten MODULARIZE factory injected as a global by /wasm-rdp2/rdp-decoder.js.
// (Single-threaded build — no SharedArrayBuffer/COEP needed. The "2" suffix is a
//  cache-bust path from the migration off the earlier threaded build.)
declare global {
  interface Window { RdpDecoder?: (opts?: any) => Promise<any>; }
}

const CODEC = { PROGRESSIVE: 9, CLEARCODEC: 8, UNCOMPRESSED: 0 };
const PTR = { MOVE: 0x0800, DOWN: 0x8000, B1: 0x1000, B2: 0x2000, B3: 0x4000, WHEEL: 0x0200, WNEG: 0x0100 };
const BTN: Record<number, number> = { 0: PTR.B1, 1: PTR.B3, 2: PTR.B2 };
const KBD_RELEASE = 0x8000, KBD_EXT = 0x0100;
const SC: Record<string, number> = { Escape:0x01,Digit1:0x02,Digit2:0x03,Digit3:0x04,Digit4:0x05,Digit5:0x06,Digit6:0x07,Digit7:0x08,Digit8:0x09,Digit9:0x0A,Digit0:0x0B,Minus:0x0C,Equal:0x0D,Backspace:0x0E,Tab:0x0F,KeyQ:0x10,KeyW:0x11,KeyE:0x12,KeyR:0x13,KeyT:0x14,KeyY:0x15,KeyU:0x16,KeyI:0x17,KeyO:0x18,KeyP:0x19,BracketLeft:0x1A,BracketRight:0x1B,Enter:0x1C,ControlLeft:0x1D,KeyA:0x1E,KeyS:0x1F,KeyD:0x20,KeyF:0x21,KeyG:0x22,KeyH:0x23,KeyJ:0x24,KeyK:0x25,KeyL:0x26,Semicolon:0x27,Quote:0x28,Backquote:0x29,ShiftLeft:0x2A,Backslash:0x2B,KeyZ:0x2C,KeyX:0x2D,KeyC:0x2E,KeyV:0x2F,KeyB:0x30,KeyN:0x31,KeyM:0x32,Comma:0x33,Period:0x34,Slash:0x35,ShiftRight:0x36,AltLeft:0x38,Space:0x39,CapsLock:0x3A,F1:0x3B,F2:0x3C,F3:0x3D,F4:0x3E,F5:0x3F,F6:0x40,F7:0x41,F8:0x42,F9:0x43,F10:0x44,F11:0x57,F12:0x58 };
const SC_EXT: Record<string, number> = { ControlRight:0x1D,AltRight:0x38,NumpadEnter:0x1C,NumpadDivide:0x35,ArrowUp:0x48,ArrowLeft:0x4B,ArrowRight:0x4D,ArrowDown:0x50,Home:0x47,End:0x4F,PageUp:0x49,PageDown:0x51,Insert:0x52,Delete:0x53,MetaLeft:0x5B,MetaRight:0x5C };

// AudioWorklet processor (runs on the dedicated audio thread): ring buffer of
// interleaved Float32 PCM. The main thread only forwards chunks, so decode
// bursts / GC / tab throttling can't glitch playback. Underrun -> silence;
// backlog past maxLead (~350ms) -> drop oldest (bounded latency).
const PCM_WORKLET = `
registerProcessor('pcm-player', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ch = 2; this.buf = null; this.cap = 0; this.r = 0; this.avail = 0; this.maxLead = 0;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d && d.init) {
        this.ch = d.ch || 2;
        this.cap = Math.floor(sampleRate * 2);
        this.maxLead = Math.floor(sampleRate * 0.35);
        this.buf = new Float32Array(this.cap * this.ch);
        this.r = 0; this.avail = 0;
        return;
      }
      if (!this.buf) return;
      const f32 = d, frames = (f32.length / this.ch) | 0;
      const over = this.avail + frames - this.maxLead;
      if (over > 0) { this.r = (this.r + over) % this.cap; this.avail -= over; }
      let w = (this.r + this.avail) % this.cap;
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < this.ch; c++) this.buf[w * this.ch + c] = f32[i * this.ch + c];
        w = (w + 1) % this.cap;
      }
      this.avail += frames;
    };
  }
  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const n = out[0].length;
    let starved = false;
    for (let i = 0; i < n; i++) {
      if (this.buf && this.avail > 0) {
        for (let c = 0; c < out.length; c++) out[c][i] = this.buf[this.r * this.ch + Math.min(c, this.ch - 1)];
        this.r = (this.r + 1) % this.cap; this.avail--;
        this.hadData = true;
      } else {
        for (let c = 0; c < out.length; c++) out[c][i] = 0;
        starved = true;
      }
    }
    // report an underrun EVENT (had data, then ran dry) — data starvation signal
    if (starved && this.hadData) { this.hadData = false; this.port.postMessage({ underrun: 1 }); }
    return true;
  }
});`;

function loadDecoderScript(): Promise<(opts?: any) => Promise<any>> {
  if (window.RdpDecoder) return Promise.resolve(window.RdpDecoder);
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/wasm-rdp2/rdp-decoder.js";
    s.onload = () => (window.RdpDecoder ? resolve(window.RdpDecoder) : reject(new Error("RdpDecoder missing")));
    s.onerror = () => reject(new Error("failed to load rdp-decoder.js"));
    document.head.appendChild(s);
  });
}

export default function WasmDesktop({ wsUrl, token, width = 1600, height = 900, onDisconnect, onError }: WasmDesktopProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hudRef = useRef<HTMLDivElement>(null); // perf HUD (toggle with 'p')
  const onDisconnectRef = useRef(onDisconnect);
  const onErrorRef = useRef(onError);
  useEffect(() => { onDisconnectRef.current = onDisconnect; }, [onDisconnect]);
  useEffect(() => { onErrorRef.current = onError; }, [onError]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let mounted = true;
    let ws: WebSocket | null = null;
    let mod: any = null;
    const cleanupFns: Array<() => void> = [];

    (async () => {
      let factory: (opts?: any) => Promise<any>;
      try { factory = await loadDecoderScript(); } catch (e: any) { onErrorRef.current?.(e.message); return; }
      mod = await factory();
      if (!mounted) return;
      // Renderer: WebGL2 preferred — texSubImage2D uploads dirty regions
      // DIRECTLY from the wasm heap (UNPACK_ROW_LENGTH strides the surface),
      // and the shader forces alpha opaque. That deletes the entire JS
      // copy+alpha pass that dominated main-thread time. Canvas2D fallback.
      const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false }) as WebGL2RenderingContext | null;
      const ctx = gl ? null : (canvas.getContext("2d") as CanvasRenderingContext2D);
      const sizeGLTexture = () => {
        if (!gl) return;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, canvas.width, canvas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      };
      if (gl) {
        const compile = (type: number, src: string) => { const sh = gl.createShader(type)!; gl.shaderSource(sh, src); gl.compileShader(sh); return sh; };
        const prog = gl.createProgram()!;
        gl.attachShader(prog, compile(gl.VERTEX_SHADER, `#version 300 es
          out vec2 uv;
          void main() {
            vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
            uv = vec2(p.x, 1.0 - p.y);
            gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
          }`));
        gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, `#version 300 es
          precision mediump float;
          uniform sampler2D t; in vec2 uv; out vec4 o;
          void main() { o = vec4(texture(t, uv).rgb, 1.0); }`));
        gl.linkProgram(prog);
        gl.useProgram(prog);
        gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        sizeGLTexture();
      }
      const uploadRegion = (s: any, x0: number, y0: number, w: number, h: number) => {
        if (!gl) return;
        const dx = s.mapX + x0, dy = s.mapY + y0;
        if (dx >= canvas.width || dy >= canvas.height) return;
        w = Math.min(w, canvas.width - dx); h = Math.min(h, canvas.height - dy);
        if (w <= 0 || h <= 0) return;
        const fb = mod._dec_surface_fb(s.dec);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, s.w);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, dx, dy, w, h, gl.RGBA, gl.UNSIGNED_BYTE, mod.HEAPU8.subarray(fb, fb + s.w * s.h * 4));
      };
      const drawGL = () => {
        if (!gl) return;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      };

      // --- perf HUD counters. mode flags show which paths are ACTIVE (gl vs 2d,
      // wk=AudioWorklet vs buf=legacy) so a stale tab is visible at a glance.
      // maxGap = longest silence between WS messages this second (network-arrival
      // stalls); au+N = audio-thread underruns (ran out of PCM = data starved).
      const perf = { frames: 0, procMs: 0, bytes: 0, maxGap: 0, lastMsg: 0, underruns: 0 };
      const hudTimer = setInterval(() => {
        if (hudRef.current) {
          hudRef.current.textContent =
            `${rendererMode()} · ${perf.frames} fps · proc ${perf.procMs.toFixed(0)} ms/s · ${(perf.bytes / 1024).toFixed(0)} KB/s · gap ${perf.maxGap.toFixed(0)}ms · au+${perf.underruns}`;
        }
        perf.frames = 0; perf.procMs = 0; perf.bytes = 0; perf.maxGap = 0; perf.underruns = 0;
      }, 1000);
      cleanupFns.push(() => clearInterval(hudTimer));

      const sendAcks = localStorage.getItem("wasmNoAcks") !== "1";
      // Persistent WASM-side tile upload buffer (grown on demand) — the per-tile
      // malloc/copy/free was measurable GC/alloc churn on the hot path.
      let tilePtr = 0, tileCap = 0;
      const surfaces = new Map<number, any>();
      const frameDirty = new Map<number, { x0: number; y0: number; x1: number; y1: number }>();
      const gfxCache = new Map<number, { w: number; h: number; buf: Uint8Array }>();
      let curFrame = 0;
      // Last clipboard text seen in EITHER direction — stops a remote copy being echoed
      // straight back by the focus sync.
      let lastClip = "";

      // audio out: AudioWorklet ring-buffer player (main thread only forwards
      // PCM). audioNext/useWorklet=false is the legacy scheduling fallback.
      let audioCtx: AudioContext | null = null, audioFmt: any = null, audioNext = 0;
      let pcmNode: AudioWorkletNode | null = null, workletReady = false, useWorklet = true;
      const rendererMode = () => `${gl ? "gl" : "2d"}·${workletReady ? "wk" : useWorklet ? "…" : "buf"}`;
      const setupAudio = async () => {
        // Context at the SOURCE rate (browser resamples at output) — the format
        // (type 30) arrives at session start, before the first user gesture.
        const ctx = new AudioContext({ sampleRate: audioFmt?.rate || 44100 });
        audioCtx = ctx;
        try {
          const url = URL.createObjectURL(new Blob([PCM_WORKLET], { type: "application/javascript" }));
          await ctx.audioWorklet.addModule(url);
          URL.revokeObjectURL(url);
          pcmNode = new AudioWorkletNode(ctx, "pcm-player", { outputChannelCount: [2] });
          pcmNode.port.onmessage = (e) => { if (e.data && e.data.underrun) perf.underruns++; };
          pcmNode.port.postMessage({ init: true, ch: audioFmt?.ch || 2 });
          pcmNode.connect(ctx.destination);
          workletReady = true;
        } catch { useWorklet = false; /* old browser: fall back to buffer scheduling */ }
      };
      const ensureAudio = () => { if (!audioCtx) setupAudio(); if (audioCtx?.state === "suspended") audioCtx.resume(); };
      let micStream: MediaStream | null = null, micCtx: AudioContext | null = null, micNode: any = null, micSrc: any = null;
      const stopMic = () => { try { micNode?.disconnect(); micSrc?.disconnect(); micStream?.getTracks().forEach((t) => t.stop()); micCtx?.close(); } catch {} micStream = micCtx = micNode = micSrc = null; };
      const startMic = async (rate: number, ch: number) => {
        if (micStream) return;
        try {
          micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          micCtx = new AudioContext({ sampleRate: rate });
          micSrc = micCtx.createMediaStreamSource(micStream);
          micNode = micCtx.createScriptProcessor(4096, 1, 1);
          micNode.onaudioprocess = (e: any) => {
            if (!ws || ws.readyState !== 1) return;
            const inp = e.inputBuffer.getChannelData(0), n = inp.length;
            const out = new Uint8Array(1 + n * 2 * (ch || 1)), view = new DataView(out.buffer);
            out[0] = 21; let off = 1;
            for (let i = 0; i < n; i++) { let s = Math.max(-1, Math.min(1, inp[i])); const v = s < 0 ? s * 32768 : s * 32767; for (let c = 0; c < (ch || 1); c++) { view.setInt16(off, v, true); off += 2; } }
            ws.send(out);
          };
          micSrc.connect(micNode); micNode.connect(micCtx.destination);
        } catch { /* mic denied */ }
      };

      const markDirty = (id: number, x0: number, y0: number, x1: number, y1: number) => {
        if (x1 <= x0 || y1 <= y0) return;
        const d = frameDirty.get(id);
        if (!d) frameDirty.set(id, { x0, y0, x1, y1 });
        else { d.x0 = Math.min(d.x0, x0); d.y0 = Math.min(d.y0, y0); d.x1 = Math.max(d.x1, x1); d.y1 = Math.max(d.y1, y1); }
      };
      // Blit scratch buffer reused across frames (2D fallback path only).
      let blitBuf: ArrayBuffer | null = null;
      const blitRegion = (s: any, r: any) => {
        const x0 = Math.max(0, r.x0), y0 = Math.max(0, r.y0), x1 = Math.min(s.w, r.x1), y1 = Math.min(s.h, r.y1);
        const w = x1 - x0, h = y1 - y0; if (w <= 0 || h <= 0) return;
        if (gl) { uploadRegion(s, x0, y0, w, h); return; }
        const fb = mod._dec_surface_fb(s.dec);
        if (!blitBuf || blitBuf.byteLength < w * h * 4) blitBuf = new ArrayBuffer(w * h * 4);
        // single pass: copy + force alpha opaque via u32 ops (RFX leaves alpha 0)
        const dst32 = new Uint32Array(blitBuf, 0, w * h);
        const heap32 = new Uint32Array(mod.HEAPU8.buffer); // re-derive: wasm heap can grow
        const fbw = fb >> 2;
        for (let y = 0; y < h; y++) {
          const src = fbw + (y0 + y) * s.w + x0, d = y * w;
          for (let x = 0; x < w; x++) dst32[d + x] = heap32[src + x] | 0xff000000;
        }
        ctx!.putImageData(new ImageData(new Uint8ClampedArray(blitBuf, 0, w * h * 4), w, h), s.mapX + x0, s.mapY + y0);
      };

      const handle = (dv: DataView, bytes: Uint8Array) => {
        const type = dv.getUint8(0);
        switch (type) {
          case 1: { const id = dv.getUint16(1, true), w = dv.getUint16(3, true), h = dv.getUint16(5, true); const old = surfaces.get(id); if (old) mod._dec_surface_free(old.dec); surfaces.set(id, { dec: mod._dec_surface_new(id, w, h), w, h, mapX: 0, mapY: 0 }); if (id === 0) { canvas.width = w; canvas.height = h; sizeGLTexture(); } break; }
          case 2: { const id = dv.getUint16(1, true), s = surfaces.get(id); if (s) { s.mapX = dv.getUint32(3, true); s.mapY = dv.getUint32(7, true); } break; }
          case 3: { const id = dv.getUint16(1, true), codec = dv.getUint16(3, true), left = dv.getUint16(5, true), top = dv.getUint16(7, true), w = dv.getUint16(9, true), h = dv.getUint16(11, true), format = dv.getUint32(13, true), data = bytes.subarray(17); const s = surfaces.get(id); if (!s) break; if (data.length > tileCap) { if (tilePtr) mod._dec_free(tilePtr); tileCap = Math.max(data.length, 65536); tilePtr = mod._dec_malloc(tileCap); } mod.HEAPU8.set(data, tilePtr); if (codec === CODEC.PROGRESSIVE) { mod._dec_surface_progressive(s.dec, tilePtr, data.length, curFrame); markDirty(id, mod._dec_surface_dx0(s.dec), mod._dec_surface_dy0(s.dec), mod._dec_surface_dx1(s.dec), mod._dec_surface_dy1(s.dec)); } else if (codec === CODEC.CLEARCODEC) { mod._dec_surface_clear(s.dec, tilePtr, data.length, left, top, w, h); markDirty(id, left, top, left + w, top + h); } else if (codec === CODEC.UNCOMPRESSED) { mod._dec_surface_uncompressed(s.dec, tilePtr, data.length, left, top, w, h, format); markDirty(id, left, top, left + w, top + h); } break; }
          case 4: curFrame = dv.getUint32(1, true); break;
          // EndFrame: paint, then frame-ack — the bridge forwards the ack to the
          // RDP server, whose flow control adapts frame production to what we
          // actually consume (native-client pacing; replaces the fixed FPS cap).
          // Debug killswitch: localStorage.setItem("wasmNoAcks","1") reverts to
          // the bridge's legacy fixed-FPS pacing (A/B the ack path w/o redeploy).
          case 5: { perf.frames++; const dirty = frameDirty.size > 0; for (const [id, r] of frameDirty) { const s = surfaces.get(id); if (s) blitRegion(s, r); } frameDirty.clear(); if (dirty) drawGL(); if (sendAcks && ws && ws.readyState === 1) { const a = new Uint8Array(5); a[0] = 22; new DataView(a.buffer).setUint32(1, dv.getUint32(1, true), true); ws.send(a); } break; }
          case 6: { const id = dv.getUint16(1, true), s = surfaces.get(id); if (s) { mod._dec_surface_free(s.dec); surfaces.delete(id); } break; }
          case 7: { const id = dv.getUint16(1, true), b = dv.getUint8(3), g = dv.getUint8(4), r = dv.getUint8(5), count = dv.getUint16(7, true); const s = surfaces.get(id); if (!s) break; const fb = mod._dec_surface_fb(s.dec), heap = mod.HEAPU8; for (let i = 0; i < count; i++) { const o = 9 + i * 8, l = dv.getUint16(o, true), t = dv.getUint16(o + 2, true), rt = dv.getUint16(o + 4, true), bt = dv.getUint16(o + 6, true); for (let y = t; y < bt; y++) { let p = fb + (y * s.w + l) * 4; for (let x = l; x < rt; x++) { heap[p] = r; heap[p + 1] = g; heap[p + 2] = b; heap[p + 3] = 255; p += 4; } } markDirty(id, l, t, rt, bt); } break; }
          case 8: { const id = dv.getUint16(1, true), slot = dv.getUint16(3, true), l = dv.getUint16(5, true), t = dv.getUint16(7, true), rt = dv.getUint16(9, true), bt = dv.getUint16(11, true); const s = surfaces.get(id), w = rt - l, h = bt - t; if (!s || w <= 0 || h <= 0) break; const fb = mod._dec_surface_fb(s.dec), heap = mod.HEAPU8, buf = new Uint8Array(w * h * 4); for (let y = 0; y < h; y++) { const src = fb + ((t + y) * s.w + l) * 4; buf.set(heap.subarray(src, src + w * 4), y * w * 4); } gfxCache.set(slot, { w, h, buf }); break; }
          case 9: { const slot = dv.getUint16(1, true), id = dv.getUint16(3, true), count = dv.getUint16(5, true); const c = gfxCache.get(slot), s = surfaces.get(id); if (!c || !s) break; const fb = mod._dec_surface_fb(s.dec), heap = mod.HEAPU8; for (let i = 0; i < count; i++) { const x = dv.getUint16(7 + i * 4, true), y = dv.getUint16(9 + i * 4, true); for (let row = 0; row < c.h; row++) { const dst = fb + ((y + row) * s.w + x) * 4; heap.set(c.buf.subarray(row * c.w * 4, (row + 1) * c.w * 4), dst); } markDirty(id, x, y, x + c.w, y + c.h); } break; }
          case 12: { const idSrc = dv.getUint16(1, true), idDst = dv.getUint16(3, true), l = dv.getUint16(5, true), t = dv.getUint16(7, true), rt = dv.getUint16(9, true), bt = dv.getUint16(11, true), count = dv.getUint16(13, true); const src = surfaces.get(idSrc), dst = surfaces.get(idDst), w = rt - l, h = bt - t; if (!src || !dst || w <= 0 || h <= 0) break; const heap = mod.HEAPU8, srcFb = mod._dec_surface_fb(src.dec), tmp = new Uint8Array(w * h * 4); for (let y = 0; y < h; y++) { const s0 = srcFb + ((t + y) * src.w + l) * 4; tmp.set(heap.subarray(s0, s0 + w * 4), y * w * 4); } const dstFb = mod._dec_surface_fb(dst.dec); for (let i = 0; i < count; i++) { const x = dv.getUint16(15 + i * 4, true), y = dv.getUint16(17 + i * 4, true); for (let row = 0; row < h; row++) { const d0 = dstFb + ((y + row) * dst.w + x) * 4; heap.set(tmp.subarray(row * w * 4, (row + 1) * w * 4), d0); } markDirty(idDst, x, y, x + w, y + h); } break; }
          case 30: { audioFmt = { rate: dv.getUint32(1, true), ch: dv.getUint16(5, true) }; if (pcmNode) pcmNode.port.postMessage({ init: true, ch: audioFmt.ch || 2 }); break; }
          case 31: {
            if (!audioFmt || !audioCtx) break;
            const ch = audioFmt.ch || 2, frames = Math.floor(((dv.byteLength - 1) / 2) / ch);
            if (frames <= 0) break;
            if (workletReady && pcmNode) {
              // hand interleaved Float32 PCM to the audio thread (transferred, no copy)
              const f32 = new Float32Array(frames * ch);
              for (let i = 0; i < frames * ch; i++) f32[i] = dv.getInt16(1 + i * 2, true) / 32768;
              pcmNode.port.postMessage(f32, [f32.buffer]);
            } else if (!useWorklet) {
              // legacy fallback: schedule an AudioBuffer; skip if drifted >400ms ahead
              if (audioNext - audioCtx.currentTime > 0.4) break;
              const buf = audioCtx.createBuffer(ch, frames, audioFmt.rate);
              for (let c = 0; c < ch; c++) { const out = buf.getChannelData(c); for (let i = 0; i < frames; i++) out[i] = dv.getInt16(1 + (i * ch + c) * 2, true) / 32768; }
              const s = audioCtx.createBufferSource(); s.buffer = buf; s.connect(audioCtx.destination);
              const t = Math.max(audioCtx.currentTime + 0.06, audioNext); s.start(t); audioNext = t + buf.duration;
            }
            break;
          }
          case 32: startMic(dv.getUint32(1, true), dv.getUint16(5, true)); break;
          // ClipText(utf8): the remote copied text -> put it on the local clipboard.
          // Best-effort: the browser only allows this while the page is focused,
          // which it is right after the Ctrl+C that triggered it.
          case 50: {
            const text = new TextDecoder().decode(bytes.subarray(1));
            lastClip = text;
            navigator.clipboard?.writeText(text).catch((err) => console.warn(`[clipboard] write failed: ${String(err)}`));
            break;
          }
          case 33: stopMic(); break;
          // Error(utf8) from the service (target unreachable, bridge died, ...):
          // surface the reason instead of a silent teardown that looks like a crash.
          case 41: { const msg = new TextDecoder().decode(bytes.subarray(1)); console.error("[bridge]", msg); onErrorRef.current?.(msg); break; }
        }
      };

      // --- input ---
      const u16 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
      const sendMouse = (flags: number, x: number, y: number) => { if (ws && ws.readyState === 1) ws.send(new Uint8Array([10, ...u16(flags), ...u16(x), ...u16(y)])); };
      const sendKey = (flags: number, sc: number) => { if (ws && ws.readyState === 1) ws.send(new Uint8Array([11, ...u16(flags), ...u16(sc)])); };
      const coords = (e: MouseEvent | WheelEvent): [number, number] => { const r = canvas.getBoundingClientRect(); const x = Math.round((e.clientX - r.left) * (canvas.width / r.width)); const y = Math.round((e.clientY - r.top) * (canvas.height / r.height)); return [Math.max(0, Math.min(canvas.width - 1, x)), Math.max(0, Math.min(canvas.height - 1, y))]; };
      let lastMove = 0;
      const onMove = (e: MouseEvent) => { const t = performance.now(); if (t - lastMove < 16) return; lastMove = t; const [x, y] = coords(e); sendMouse(PTR.MOVE, x, y); };
      const onDown = (e: MouseEvent) => { e.preventDefault(); canvas.focus(); ensureAudio(); const [x, y] = coords(e); sendMouse(PTR.DOWN | (BTN[e.button] || PTR.B1), x, y); };
      const onUp = (e: MouseEvent) => { e.preventDefault(); const [x, y] = coords(e); sendMouse(BTN[e.button] || PTR.B1, x, y); };
      const onCtx = (e: Event) => e.preventDefault();
      const onWheel = (e: WheelEvent) => { e.preventDefault(); const [x, y] = coords(e); let d = Math.max(-120, Math.min(120, -e.deltaY)); let f = PTR.WHEEL; if (d < 0) { f |= PTR.WNEG; d = -d; } sendMouse(f | (d & 0xff), x, y); };
      const mapKey = (code: string) => (code in SC ? { sc: SC[code], ext: false } : code in SC_EXT ? { sc: SC_EXT[code], ext: true } : null);
      // --- clipboard (text only): local -> remote ---
      // ClipText(51, utf8) tells the bridge what the remote should paste. Refused (not
      // truncated) past WASM_CLIPBOARD_MAX_BYTES so a paste is never silently cut short.
      const textEncoder = new TextEncoder();
      // `force` = an explicit Ctrl+V: always send, because the remote may have copied
      // something non-text since (we never hear about that), so "same as last time"
      // doesn't mean the remote still has it. The bridge dedupes on its side.
      const sendClip = (text: string, force = false) => {
        if (!text || (!force && text === lastClip) || !ws || ws.readyState !== 1) return;
        const utf8 = textEncoder.encode(text);
        if (utf8.length > WASM_CLIPBOARD_MAX_BYTES) {
          console.warn(`[clipboard] ${utf8.length} bytes exceeds the ${WASM_CLIPBOARD_MAX_BYTES}-byte limit — not sent`);
          return;
        }
        const msg = new Uint8Array(1 + utf8.length);
        msg[0] = 51; msg.set(utf8, 1);
        ws.send(msg);
        lastClip = text;
      };
      // Ctrl/Cmd+V: hold the V key, let the browser fire its 'paste' event (works in
      // every browser, no permission prompt), ship that text, THEN send V — otherwise
      // the remote pastes whatever it had before. Falls through after a short wait if
      // no paste event comes (e.g. clipboard holds an image).
      let pendingV = false, vReleased = false, pasteTimer: ReturnType<typeof setTimeout> | null = null;
      const vKey = SC.KeyV;
      const flushV = () => {
        if (!pendingV) return;
        pendingV = false;
        if (pasteTimer) { clearTimeout(pasteTimer); pasteTimer = null; }
        sendKey(0, vKey);
        if (vReleased) sendKey(KBD_RELEASE, vKey);
        vReleased = false;
      };
      const onPaste = (e: ClipboardEvent) => {
        if (!pendingV) return;
        e.preventDefault();
        sendClip(e.clipboardData?.getData("text/plain") ?? "", true);
        if (pasteTimer) clearTimeout(pasteTimer);
        pasteTimer = setTimeout(flushV, WASM_CLIPBOARD_KEY_DELAY_MS);
      };
      // Focus sync: covers right-click -> Paste inside the remote (no Ctrl+V to hook).
      // Needs clipboard-read permission; a denial is expected and ignored.
      const onFocus = () => { navigator.clipboard?.readText?.().then((t) => sendClip(t)).catch(() => {}); };

      const onKeyDown = (e: KeyboardEvent) => {
        const m = mapKey(e.code); if (!m) return;
        if (e.code === "KeyV" && (e.ctrlKey || e.metaKey) && !e.altKey) {
          // NO preventDefault — that would suppress the paste event we're waiting for.
          if (pendingV || e.repeat) return;
          pendingV = true; vReleased = false;
          pasteTimer = setTimeout(flushV, WASM_CLIPBOARD_PASTE_WAIT_MS);
          return;
        }
        e.preventDefault(); sendKey(m.ext ? KBD_EXT : 0, m.sc);
      };
      const onKeyUp = (e: KeyboardEvent) => {
        const m = mapKey(e.code); if (!m) return;
        e.preventDefault();
        if (e.code === "KeyV" && pendingV) { vReleased = true; return; } // flushV sends it
        sendKey(KBD_RELEASE | (m.ext ? KBD_EXT : 0), m.sc);
      };
      canvas.tabIndex = 0;
      canvas.addEventListener("mousemove", onMove); canvas.addEventListener("mousedown", onDown); canvas.addEventListener("mouseup", onUp); canvas.addEventListener("contextmenu", onCtx); canvas.addEventListener("wheel", onWheel, { passive: false });
      window.addEventListener("keydown", onKeyDown); window.addEventListener("keyup", onKeyUp);
      window.addEventListener("paste", onPaste); window.addEventListener("focus", onFocus);
      cleanupFns.push(() => { canvas.removeEventListener("mousemove", onMove); canvas.removeEventListener("mousedown", onDown); canvas.removeEventListener("mouseup", onUp); canvas.removeEventListener("contextmenu", onCtx); canvas.removeEventListener("wheel", onWheel); window.removeEventListener("keydown", onKeyDown); window.removeEventListener("keyup", onKeyUp); window.removeEventListener("paste", onPaste); window.removeEventListener("focus", onFocus); if (pasteTimer) clearTimeout(pasteTimer); stopMic(); });

      // --- transport ---
      const url = token ? `${wsUrl}${wsUrl.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : wsUrl;
      ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      // Protocol v2 handshake: ClientHello(24) tells the service we parse
      // batched frames and send frame-acks; it replies ServerHello(40) and from
      // that point every WS message is a batch of [u32 len][msg] records
      // (typically one whole frame). Old services ignore the hello -> legacy
      // one-message-per-tile parsing stays in effect.
      let batchMode = false;
      ws.onopen = () => { ws?.send(new Uint8Array([24, 2])); };
      ws.onmessage = (ev) => {
        const t0 = performance.now();
        if (perf.lastMsg) { const gap = t0 - perf.lastMsg; if (gap > perf.maxGap) perf.maxGap = gap; }
        perf.lastMsg = t0;
        perf.bytes += ev.data.byteLength;
        const bytes = new Uint8Array(ev.data);
        if (!batchMode) {
          if (bytes[0] === 40) { batchMode = bytes[1] >= 2; }
          else handle(new DataView(ev.data), bytes);
        } else {
          const dv = new DataView(ev.data);
          let off = 0;
          while (off + 4 <= bytes.length) {
            const len = dv.getUint32(off, true);
            handle(new DataView(ev.data, off + 4, len), bytes.subarray(off + 4, off + 4 + len));
            off += 4 + len;
          }
        }
        perf.procMs += performance.now() - t0;
      };
      ws.onclose = () => onDisconnectRef.current?.();
      ws.onerror = () => onErrorRef.current?.("bridge connection error");
    })();

    return () => { mounted = false; try { ws?.close(); } catch {} cleanupFns.forEach((f) => f()); };
  }, [wsUrl]);

  return (
    <>
      {/* Scale-to-fit: the session is a fixed resolution (WASM_RESOLUTION), so the canvas
          is shrunk with CSS to fit the window — aspect kept, centered, letterboxed, never
          upscaled past 1:1 and never scrolling. Mouse input stays exact: coords() maps
          through getBoundingClientRect() (CSS size) back to canvas.width/height. */}
      <div
        style={{
          width: "100%",
          height: "100%",
          minHeight: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
          background: "#000",
        }}
      >
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          style={{
            display: "block",
            background: "#000",
            maxWidth: "100%",
            maxHeight: "100%",
            width: "auto",
            height: "auto",
          }}
        />
      </div>
      {/* Temporary perf HUD for the optimization pass — shows FPS, per-second
          processing time (decode+composite+blit), and inbound bandwidth. */}
      <div ref={hudRef} style={{ position: "fixed", top: 4, left: 4, zIndex: 9999, font: "12px monospace", color: "#0f0", background: "rgba(0,0,0,0.65)", padding: "2px 6px", borderRadius: 3, pointerEvents: "none" }}>perf…</div>
    </>
  );
}
