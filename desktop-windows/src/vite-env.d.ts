/// <reference types="vite/client" />

// Custom build-time env vars (typed so `import.meta.env.VITE_*` is strict).
interface ImportMetaEnv {
  /** Control-plane base URL (REQUIRED for production builds). See lib/config.ts. */
  readonly VITE_API_URL?: string;
  /** "1" ships the LAN-only (Direct-only) on-prem client. See lib/config.ts. */
  readonly VITE_LAN_ONLY?: string;
  // REMOVED 2026-07-31: VITE_RDP_DOMAIN. The pool flow's domain now comes from the server with
  // each lease (the pool's domain-join account), not from the build. See lib/config.ts.
  /** "1" shows the (unfinished) Pools tab. Hidden in shipped builds. */
  readonly VITE_ENABLE_POOLS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
