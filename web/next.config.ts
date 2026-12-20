import type { NextConfig } from "next";

// ============================================================================
// Next.js 16 config.
//
// This file is intentionally almost empty. Three options that used to live here
// are gone, and each absence is load-bearing — read before adding anything back.
//
// 1. NO `webpack` KEY.
//    There used to be a `webpack: (config) => ...` block enabling `topLevelAwait`
//    (for @novnc/novnc) and `asyncWebAssembly` (for the `import("ironrdp-web")`
//    ESM .wasm import). Both packages are BENCHED as of 2026-07-27 and removed
//    from package.json, so nothing needs those flags.
//
//    Keep it that way: Next.js 16 runs Turbopack by default and FAILS the build
//    outright if a webpack config is present. If you ever need bundler-level WASM
//    handling again, prefer the pattern the LIVE RemoteFX decoder already uses —
//    build with `wasm-pack --target web`, drop the artifact in public/, and load
//    it with a <script> tag (see app/connect/[id]/wasm-desktop.tsx and
//    /wasm-rdp2/). That path never touches the bundler at all, so it works under
//    Turbopack and webpack alike.
//
// 2. NO `eslint` KEY.
//    ESLint is removed from this project (no config, no dep) — deliberate: it
//    dragged in 9 of 14 npm-audit findings via a transitive brace-expansion DoS,
//    and its signal-to-noise didn't justify the weight. The old
//    `eslint: { ignoreDuringBuilds: true }` safety net is gone because Next.js 16
//    REMOVED the option entirely; re-adding it is an unknown-config error. It is
//    also unnecessary now — `next build` no longer lints, and `next lint` was
//    removed. If linting returns, wire up ESLint (flat config) or Biome as its
//    own npm script, not through next.config.
//
// 3. NO COOP/COEP HEADERS.
//    The WASM decoder at /wasm-rdp2/ is a single-threaded build (verified
//    byte-identical decode against the proven -pthread build), so it needs no
//    SharedArrayBuffer and therefore no cross-origin isolation. That's
//    deliberate: enabling isolation broke dev-mode dynamic-chunk loading
//    ("Loading chunk wasm-desktop failed"). No headers = clean load.
// ============================================================================

const nextConfig: NextConfig = {
  // OFF because StrictMode double-invokes effects in dev, which opened two
  // WebSockets against the same single-use IronRDP tunnel token — the second
  // reused the spent nonce and the first got torn down mid-handshake.
  //
  // NOTE 2026-07-27: that reason is now GONE — IronRDP is benched. So this is a
  // candidate to flip back to `true`, but it is deliberately left off pending a
  // real test pass: the guacd and WASM-bridge canvases have never run under
  // StrictMode and they open single-use tunnel tokens too, so flipping it could
  // surface the same class of double-invoke bug there. Prod builds never
  // double-invoke, so this only affects dev.
  reactStrictMode: false,

  // Self-contained server bundle (.next/standalone/server.js + only the node
  // modules it actually uses) — what web/Dockerfile ships. Vercel ignores it.
  output: "standalone",
};

export default nextConfig;
