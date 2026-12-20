/**
 * Type declarations for guacamole-common-js.
 * Only the subset used by DesktopArk is declared here.
 */
declare module "guacamole-common-js" {
  /** Opaque inbound stream handle (clipboard/audio data from the remote). */
  export interface InputStream {
    sendAck(message: string, code: number): void;
  }

  /** Opaque outbound stream handle created by the client (local → remote). */
  export interface OutputStream {
    sendEnd(): void;
  }

  export class WebSocketTunnel {
    constructor(url: string);
    onerror: ((status: { code?: number; message?: string }) => void) | null;
    /** Raw instruction dispatch — invoked for every server→client opcode.
     *  Wrapped by the perf HUD to measure inbound frame/byte/draw stats. */
    oninstruction: ((opcode: string, params: string[]) => void) | null;
  }

  export class Client {
    constructor(tunnel: WebSocketTunnel);

    connect(data?: string): void;
    disconnect(): void;
    sendKeyEvent(pressed: number, keysym: number): void;
    sendMouseState(state: {
      x: number;
      y: number;
      left: boolean;
      middle: boolean;
      right: boolean;
      up: boolean;
      down: boolean;
    }): void;
    sendSize(width: number, height: number): void;
    getDisplay(): Display;

    /** Open an outbound audio input stream (mic → remote). */
    createAudioStream(mimetype: string): OutputStream;
    /** Open an outbound clipboard stream (local → remote). */
    createClipboardStream(mimetype: string): OutputStream;

    onstatechange: ((state: number) => void) | null;
    onerror: ((error: { code?: number; message?: string }) => void) | null;
    /** Inbound speaker audio stream opened by the remote. */
    onaudio: ((stream: InputStream, mimetype: string) => void) | null;
    /** Inbound clipboard stream opened by the remote. */
    onclipboard: ((stream: InputStream, mimetype: string) => void) | null;
  }

  export class Display {
    getElement(): HTMLElement;
    getWidth(): number;
    getHeight(): number;
    scale(scale: number): void;
    getScale(): number;
    showCursor(shown: boolean): void;
    onresize: (() => void) | null;
  }

  export class Keyboard {
    constructor(element: HTMLElement | Document);
    onkeydown: ((keysym: number) => void) | null;
    onkeyup: ((keysym: number) => void) | null;
  }

  export class Mouse {
    constructor(element: HTMLElement);
    onmousedown:
      | ((state: {
          x: number;
          y: number;
          left: boolean;
          middle: boolean;
          right: boolean;
          up: boolean;
          down: boolean;
        }) => void)
      | null;
    onmouseup:
      | ((state: {
          x: number;
          y: number;
          left: boolean;
          middle: boolean;
          right: boolean;
          up: boolean;
          down: boolean;
        }) => void)
      | null;
    onmousemove:
      | ((state: {
          x: number;
          y: number;
          left: boolean;
          middle: boolean;
          right: boolean;
          up: boolean;
          down: boolean;
        }) => void)
      | null;
  }

  // ── Stream readers / writers ──────────────────────────────────────────────
  export class ArrayBufferWriter {
    constructor(stream: OutputStream);
    sendData(data: ArrayBufferLike): void;
  }

  export class StringReader {
    constructor(stream: unknown);
    ontext: ((text: string) => void) | null;
    onend: (() => void) | null;
  }

  export class BlobReader {
    constructor(stream: unknown, mimetype: string);
    onend: (() => void) | null;
    getBlob(): Blob;
  }

  export class StringWriter {
    constructor(stream: OutputStream);
    sendText(text: string): void;
    sendEnd(): void;
  }

  export class BlobWriter {
    constructor(stream: OutputStream);
    oncomplete: (() => void) | null;
    sendBlob(blob: Blob): void;
    sendEnd(): void;
  }

  /** Singleton AudioContext factory — used to resume audio under the browser
   *  autoplay policy. */
  export const AudioContextFactory: {
    getAudioContext(): AudioContext;
  };
}
