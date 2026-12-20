// Production WS service for the WASM RDP route. Runs inside its own container,
// isolated from guacd/relay. Per browser WebSocket it spawns a dedicated
// rdp-bridge process (target + creds from a signed token, or env for a Phase-1
// perf test) and pumps bytes both ways. Serves the viewer + decoder with the
// COOP/COEP headers the threaded decoder needs.
const http = require("http"), fs = require("fs"), path = require("path"), net = require("net"), crypto = require("crypto");
const dns = require("dns").promises;
const { spawn } = require("child_process");
const { WebSocketServer } = require("ws");

const PORT = Number(process.env.PORT || 8090);
// Bind LOOPBACK by default. The container runs with `network_mode: host` so the
// bridge can reach the LAN's RDP hosts — which also means a 0.0.0.0 bind puts
// this service directly on the box's public interface, reachable without nginx
// or the relay. The relay proxies to us on 127.0.0.1 (its BRIDGE_URL), so
// loopback is all we need. Override only for a deliberate split-host setup.
const BIND = process.env.BRIDGE_BIND || "127.0.0.1";
const WEB = path.join(__dirname, "web");
const BRIDGE = process.env.BRIDGE_BIN || "/usr/local/bin/rdp-bridge";
const MAX_FPS = String(process.env.BRIDGE_MAX_FPS || "30");
// Set BRIDGE_LOG_LEVEL=INFO to see GFX/pace progress in docker logs. Validated
// against FreeRDP's levels so a mangled env value can't break the spawn args.
const LOG_LEVEL = ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL", "OFF"]
  .includes(String(process.env.BRIDGE_LOG_LEVEL || "").toUpperCase())
  ? String(process.env.BRIDGE_LOG_LEVEL).toUpperCase() : "WARN";
// GFX codec caps to advertise (BRIDGE_GFX env, whitelist-validated). RFX is the
// proven default; AVC420/AVC444 are the H.264 rollout (needs the WebCodecs
// viewer — do not enable in prod until that ships).
const GFX_MODES = ["RFX", "progressive", "AVC420", "AVC444"];
const GFX = GFX_MODES.find((m) => m.toLowerCase() === String(process.env.BRIDGE_GFX || "").toLowerCase()) || "RFX";
const SIZE = process.env.RDP_SIZE || "1920x1080"; // fallback only; token size wins
const HMAC = process.env.TUNNEL_HMAC_SECRET || "";
const ENC_KEY = process.env.TUNNEL_ENC_KEY || ""; // base64, 32 bytes -> guac-style JWE

// ---------------------------------------------------------------------------
// Authorization. Every mode is EXPLICIT and fails closed.
//
// This service is reachable on the host network namespace, so it cannot rely on
// the relay's checks — it repeats them. The relay (dmz-relay/bridge.go) verifies
// the same token and owns single-use nonce enforcement; we re-verify signature,
// expiry and target independently.
// ---------------------------------------------------------------------------

// DEV ONLY. The JWS path carries RDP credentials base64'd inside the token —
// i.e. readable by anyone who sees the URL — so it stays off unless explicitly
// enabled. Same gating idiom as the desktop client's DESKTOPARK_DEV_SELF_MINT.
const ALLOW_DEV_JWS = process.env.BRIDGE_ALLOW_DEV_JWS === "1";

// DEV ONLY. Phase-1 perf test: serve a hardcoded target to a browser that
// presents NO token at all. Gated because leaving it on turns every reachable
// WebSocket into an unauthenticated RDP session with baked-in credentials. Note
// this only ever applies when NO token is presented — a token that is present
// but invalid is always rejected, never downgraded to this.
const ALLOW_ENV_TARGET = process.env.BRIDGE_ALLOW_ENV_TARGET === "1";
const ENV_TARGET = process.env.RDP_HOST
  ? { host: process.env.RDP_HOST, port: String(process.env.RDP_PORT || 3389), user: process.env.RDP_USER, pass: process.env.RDP_PASS,
      width: 0, height: 0, network: "lan", perf: null }
  : null;

// Target allowlist — same CIDRs and env var as the relay (dmz-relay/netguard.go),
// so one setting covers both. Without this a valid token could point the bridge
// (and its pre-spawn TCP probe) at any host:port reachable from the DMZ box.
//
// This was a PREFIX REGEX and it did not work: `10.attacker.com` matches
// /^10\./, and dns then hands back whatever public address the attacker serves.
// Now the address is parsed and range-checked, and — just as important — the
// VETTED ADDRESS is what gets probed and passed to FreeRDP, so there is no
// second lookup for a rebinding answer to win.
const DEFAULT_ALLOW_CIDRS = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8";
// Fail loud if the removed regex var is still set, rather than booting with a
// wider allowlist than whoever configured the box believes it has.
if (process.env.TUNNEL_HOST_ALLOWLIST_REGEX) {
  console.error(
    "FATAL: TUNNEL_HOST_ALLOWLIST_REGEX is no longer supported (a prefix regex let " +
    "`10.attacker.com` through). Remove it and set TUNNEL_HOST_ALLOWLIST_CIDRS instead, " +
    `e.g. TUNNEL_HOST_ALLOWLIST_CIDRS=${DEFAULT_ALLOW_CIDRS}`
  );
  process.exit(1);
}
// net.BlockList is a membership test, not a policy — we use it as an ALLOW list
// (check() true = permitted here). Built into Node, so no dependency for CIDR math.
const ALLOW_NETS = new net.BlockList();
const ALLOW_CIDRS = String(process.env.TUNNEL_HOST_ALLOWLIST_CIDRS || DEFAULT_ALLOW_CIDRS)
  .split(",").map((c) => c.trim()).filter(Boolean);
for (const cidr of ALLOW_CIDRS) {
  const [addr, bits] = cidr.split("/");
  const family = net.isIPv6(addr) ? "ipv6" : "ipv4";
  if (!net.isIP(addr) || !bits || Number.isNaN(Number(bits))) {
    console.error(`FATAL: invalid TUNNEL_HOST_ALLOWLIST_CIDRS entry: ${cidr}`);
    process.exit(1);
  }
  ALLOW_NETS.addSubnet(addr, Number(bits), family);
}
const ALLOWED_PORTS = new Set(
  String(process.env.TUNNEL_ALLOWED_PORTS || "3389,5900")
    .split(",").map((p) => Number(p.trim())).filter((p) => p > 0 && p < 65536)
);

const ipAllowed = (ip) => ALLOW_NETS.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");

// Resolve a token's host claim to ONE vetted address, or null.
// A literal IP is range-checked directly; a name is resolved and every answer is
// range-checked. Hostnames stay supported because RAS/AWS/Azure desktops carry
// computerName/fqdn (web/lib/providers/hostname.ts) rather than an IP.
async function resolveTarget(host) {
  const h = String(host || "").trim();
  if (!h) return reject("empty host");
  if (net.isIP(h)) {
    return ipAllowed(h) ? h : reject("address outside allowed ranges", h);
  }
  if (h.length > 253 || !/^[A-Za-z0-9._-]+$/.test(h) || h.includes("..")) {
    return reject("malformed hostname", h);
  }
  let answers;
  try {
    answers = await dns.lookup(h, { all: true, verbatim: true });
  } catch (e) {
    return reject("dns lookup failed", `${h}: ${e.code || e.message}`);
  }
  const allowed = answers.map((a) => a.address).filter(ipAllowed);
  if (!allowed.length) {
    return reject("resolved only to disallowed addresses", `${h} -> ${answers.map((a) => a.address).join(",")}`);
  }
  if (allowed.length !== answers.length) {
    // We pinned an allowed address, so this is not fatal — but a name answering
    // with both private and public records is what rebinding looks like.
    console.warn(`[auth] ${h} also resolved to disallowed addresses; pinned ${allowed[0]}`);
  }
  return allowed[0];
}

// Each session spawns a FreeRDP process; cap concurrency so a burst of upgrades
// can't exhaust the box. Mirrors the relay's RELAY_MAX_TUNNELS.
const MAX_SESSIONS = Number(process.env.BRIDGE_MAX_SESSIONS || 25);
let liveSessions = 0;

const MIME = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" };

// FreeRDP connection types we accept from a token (mirrors the desktop client).
// Allowlisted before it's ever put on the command line — never trust the token value.
const NETWORKS = new Set(["broadband-low", "broadband-high", "wan", "lan"]);

// Map decrypted/verified claims -> spawn target. Guac-style claims carry creds
// under `rdp`; our own JWS may put them at top level.
// Log why a token was refused, then refuse. Reasons stay in the container log —
// the client only ever sees the socket close.
function reject(reason, detail) {
  console.warn(`[auth] token rejected: ${reason}${detail ? ` (${detail})` : ""}`);
  return null;
}

function claimsToTarget(c) {
  if (!c || !c.host) return reject("no host claim");
  // exp is REQUIRED, matching the relay's validateTimeClaims. It used to be
  // optional (`if (c.exp && ...)`), so a token minted without one never expired.
  if (typeof c.exp !== "number") return reject("missing exp");
  if (Date.now() / 1000 > c.exp) return reject("expired");
  // jti must be present. Single-use is enforced by the relay's nonce store, which
  // claims the jti before proxying to us; requiring the field here means a token
  // that reached us some other way still can't be replayed without one.
  if (!c.jti) return reject("missing jti");
  const port = Number(c.port || 3389);
  // The host RANGE check is not here: it needs DNS, so it runs in resolveTarget()
  // at upgrade time, where the vetted address can be pinned onto the target.
  if (!ALLOWED_PORTS.has(port)) return reject("port not allowed", String(port));
  const rdp = c.rdp || {};
  const user = rdp.username ?? c.user ?? c.username;
  const pass = rdp.password ?? c.pass ?? c.password;
  // Resolution comes per-session from the token (the app's quality tier), not env.
  const w = Number(rdp.width) || Number(c.width) || 0;
  const h = Number(rdp.height) || Number(c.height) || 0;
  // Connection type → FreeRDP /network:. ALLOWLISTED (same 4 values as the desktop
  // client) so a token-supplied value can never inject an extra CLI arg. Default lan.
  const rawNet = rdp.network ?? c.network;
  const network = NETWORKS.has(rawNet) ? rawNet : "lan";
  return { host: c.host, port: String(port), user, pass, domain: rdp.domain ?? c.domain,
           width: w, height: h, network, perf: rdp.perf || null };
}

// Map the token's perf flags (from the app's quality tier) to FreeRDP toggles.
// Lower tiers disable wallpaper/themes/animations/etc. -> less to encode + send.
function perfArgs(perf) {
  if (!perf) return [];
  const f = (name, on) => (on ? "+" : "-") + name;
  return [
    f("wallpaper", perf.wallpaper),
    f("themes", perf.themes),
    f("menu-anims", perf.menuAnims),
    f("window-drag", perf.windowDrag),
    f("fonts", perf.fonts),
  ];
}

// Guac-compatible JWE (compact: header.encKey.iv.ct.tag; alg=dir, enc=A256GCM).
// Decrypt with the 32-byte TUNNEL_ENC_KEY using Node's AES-256-GCM — no extra dep.
function decryptJWE(token) {
  if (!ENC_KEY) return reject("JWE presented but TUNNEL_ENC_KEY is not configured");
  const p = token.split(".");
  if (p.length !== 5) return null;
  try {
    const key = Buffer.from(ENC_KEY, "base64");
    if (key.length !== 32) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(p[2], "base64url"));
    d.setAuthTag(Buffer.from(p[4], "base64url"));
    d.setAAD(Buffer.from(p[0], "ascii")); // AAD = the protected header (b64url string)
    const pt = Buffer.concat([d.update(Buffer.from(p[3], "base64url")), d.final()]);
    return claimsToTarget(JSON.parse(pt.toString("utf8")));
  } catch { return reject("JWE decrypt/parse failed"); }
}

// Our own HS256 JWS (creds only base64 — dev/testing, gated by ALLOW_DEV_JWS).
function verifyJWS(token) {
  if (!HMAC) return reject("JWS presented but TUNNEL_HMAC_SECRET is not configured");
  const p = token.split(".");
  if (p.length !== 3) return null;
  const expect = crypto.createHmac("sha256", HMAC).update(p[0] + "." + p[1]).digest("base64url");
  // Constant-time compare: a plain !== leaks the position of the first differing
  // byte through timing. Buffers must match in length for timingSafeEqual, so an
  // early length check (not secret — it's a fixed-size digest) guards it.
  const got = Buffer.from(p[2], "utf8"), want = Buffer.from(expect, "utf8");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    return reject("JWS signature mismatch");
  }
  try { return claimsToTarget(JSON.parse(Buffer.from(p[1], "base64url").toString())); }
  catch { return reject("JWS payload parse failed"); }
}

// Verify a presented token. Dispatch is by segment count, so a token is checked
// by exactly ONE mode — it can never be retried against a second, weaker one.
// Returns null on ANY failure, and the caller MUST reject on null: there is no
// fallback target. (This used to be `decryptJWE(token) || verifyJWS(token)`,
// which returned null with no secrets configured and let the caller fall through
// to a hardcoded env target — an unauthenticated session.)
function verifyToken(token) {
  const segs = token.split(".").length;
  if (segs === 5) return decryptJWE(token);
  if (segs === 3) {
    if (!ALLOW_DEV_JWS) return reject("JWS tokens are disabled (set BRIDGE_ALLOW_DEV_JWS=1 for dev)");
    return verifyJWS(token);
  }
  return reject("malformed token", `${segs} segments`);
}

const server = http.createServer((req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  // decodeURIComponent throws URIError on a malformed escape ("/%"). Thrown from
  // a request handler that is an uncaught exception, which takes the whole
  // process down along with every live session — and this path needs no token,
  // so it was a one-request remote kill. Reject the request instead.
  let name;
  try {
    name = decodeURIComponent((req.url || "/").split("?")[0]);
  } catch {
    res.statusCode = 400; res.end("bad request"); return;
  }
  if (name === "/") name = "/viewer.html";
  const f = path.join(WEB, name);
  // startsWith(WEB) alone would also accept a sibling like /app/web-backup —
  // the separator is what pins it to the directory rather than the prefix.
  if (!(f === WEB || f.startsWith(WEB + path.sep)) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.statusCode = 404; res.end("not found"); return; }
  res.setHeader("Content-Type", MIME[path.extname(f)] || "application/octet-stream");
  fs.createReadStream(f).pipe(res);
});

// Echo back whichever subprotocol the client offered. The viewer carries the
// session token in Sec-WebSocket-Protocol (see sessionToken below), and a client
// that offers a subprotocol expects to see one selected.
const wss = new WebSocketServer({
  noServer: true,
  handleProtocols: (protocols) => [...protocols][0] || false,
});

// Session token, preferring the WebSocket subprotocol over ?token=. A browser
// cannot set arbitrary WS headers, so the subprotocol is the only way to keep the
// token out of the URL (request lines, proxy logs, history). The query form is
// still accepted for peers that have not switched; both are verified identically.
const TOKEN_SUBPROTOCOL_PREFIX = "desktopark.token.";
function sessionToken(req, url) {
  const offered = req.headers["sec-websocket-protocol"] || "";
  for (const entry of offered.split(",")) {
    const e = entry.trim();
    if (e.startsWith(TOKEN_SUBPROTOCOL_PREFIX)) {
      const tok = e.slice(TOKEN_SUBPROTOCOL_PREFIX.length);
      if (tok) return tok;
    }
  }
  return url.searchParams.get("token");
}

server.on("upgrade", (req, sock, head) => {
  const url = new URL(req.url, "http://x");
  const token = sessionToken(req, url);
  const peer = req.socket.remoteAddress || "?";
  let target = null;

  if (token) {
    // A presented token DECIDES the session or refuses it. No fallback: an
    // expired, forged, or disallowed token must never be downgraded to something
    // that still opens a desktop.
    target = verifyToken(token);
    if (!target) { console.warn(`[auth] refused session from ${peer}`); sock.destroy(); return; }
  } else if (ALLOW_ENV_TARGET && ENV_TARGET) {
    console.warn(`[auth] DEV env-target session from ${peer} (no token) -> ${ENV_TARGET.host}:${ENV_TARGET.port}`);
    target = ENV_TARGET;
  } else {
    console.warn(`[auth] refused session from ${peer}: no token presented`);
    sock.destroy();
    return;
  }

  if (liveSessions >= MAX_SESSIONS) {
    console.warn(`[auth] refused session from ${peer}: at cap (${MAX_SESSIONS} live)`);
    sock.destroy();
    return;
  }

  // Range-check + PIN the destination. The env-target dev path goes through this
  // too — it used to skip the allowlist entirely.
  //
  // The pinned IP replaces target.host, so both the reachability probe and
  // FreeRDP's /v: get the address we vetted. hostLabel keeps the original for
  // logs. Note this means FreeRDP connects by IP: fine here because the bridge
  // always passes /cert:ignore and authenticates with NLA/NTLM, neither of which
  // needs a hostname. It would matter if we ever moved this path to Kerberos.
  resolveTarget(target.host).then((pinned) => {
    if (!pinned) { console.warn(`[auth] refused session from ${peer}: target not allowed`); sock.destroy(); return; }
    const pinnedTarget = { ...target, host: pinned, hostLabel: target.host };
    sock.setNoDelay(true); // small trailing msgs (EndFrame/acks) must not Nagle-stall
    wss.handleUpgrade(req, sock, head, (ws) => session(ws, pinnedTarget));
  }).catch((e) => {
    console.warn(`[auth] refused session from ${peer}: target resolution error: ${e.message}`);
    try { sock.destroy(); } catch {}
  });
});

// Wire types (bridge -> browser) that build up a frame: batch these and flush
// on EndFrame(5)/anything else, so the browser gets one WS message per frame
// instead of one per tile. Only active after the viewer's ClientHello (24).
const FRAME_BUILDING = new Set([3, 4, 7, 8, 9, 12]);
const BATCH_MAX = 512 * 1024;      // flush mid-frame if a frame grows huge
const WS_BUF_HIGH = 1 << 20;       // pause sink above this (≈ WAN backlog cap)
const WS_BUF_LOW = 256 * 1024;     // resume below this
// Must match the bridge's input buffer (tf_channels.c input_reader msg[65536]).
const VIEWER_MSG_MAX = 65536;

// Quick TCP probe of the RDP target before spawning a bridge: an unreachable
// host otherwise means a silent 15s FreeRDP connect timeout and a WS close the
// viewer can't distinguish from a crash.
function probe(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port: Number(port) });
    const done = (ok) => { try { s.destroy(); } catch {} resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.on("connect", () => done(true));
    s.on("error", () => done(false));
  });
}

// The bridge child gets an ALLOWLISTED environment, never ours: this process
// holds TUNNEL_ENC_KEY / TUNNEL_HMAC_SECRET (the keys that mint every tenant's
// tokens), and FreeRDP talks to a remote server — nothing in it should be able to
// read those back out of /proc/<pid>/environ.
const CHILD_ENV_PASSTHROUGH = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "BRIDGE_MAX_INFLIGHT", "WLOG_LEVEL"];
function childEnv(sinkPort) {
  const env = {};
  for (const k of CHILD_ENV_PASSTHROUGH) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.BRIDGE_SINK_PORT = String(sinkPort);
  env.BRIDGE_MAX_FPS = MAX_FPS;
  return env;
}

function session(ws, target) {
  liveSessions++;
  let bridge = null, sink = null;
  let batchMode = false;           // set by ClientHello (type 24)
  let batch = [], batchBytes = 0;
  let paused = false, resumeTimer = null, pauseLogged = 0;

  // Backpressure: if the browser/WAN can't drain ws.bufferedAmount, stop
  // reading the sink. TCP then blocks the bridge's writes -> the GFX thread ->
  // the RDP transport, so the server slows down instead of us buffering stale
  // frames at the WAN edge (the "fine for a while, then stutters" failure).
  function checkBackpressure() {
    if (paused || !sink || ws.bufferedAmount <= WS_BUF_HIGH) return;
    paused = true;
    sink.pause();
    const now = Date.now();
    if (now - pauseLogged > 5000) { pauseLogged = now; console.log(`[session] backpressure: ws buffered ${ws.bufferedAmount}B, sink paused`); }
    resumeTimer = setInterval(() => {
      if (ws.readyState !== ws.OPEN) { clearInterval(resumeTimer); resumeTimer = null; return; }
      if (ws.bufferedAmount <= WS_BUF_LOW) {
        clearInterval(resumeTimer); resumeTimer = null; paused = false;
        if (sink) sink.resume();
      }
    }, 20);
  }

  function flush() {
    if (!batch.length) return;
    ws.send(batch.length === 1 ? batch[0] : Buffer.concat(batch, batchBytes));
    batch = []; batchBytes = 0;
    checkBackpressure();
  }

  const AUDIO_TYPES = new Set([30, 31, 32, 33]);

  function deliver(msg) { // msg = [u8 type][payload], no length prefix
    if (ws.readyState !== ws.OPEN) return;
    if (!batchMode) { ws.send(msg); checkBackpressure(); return; }
    const pre = Buffer.alloc(4); pre.writeUInt32LE(msg.length);
    if (AUDIO_TYPES.has(msg[0])) {
      // Audio jumps the queue: don't let a PCM chunk sit behind a half-built
      // video frame (up to BATCH_MAX ≈ hundreds of ms at WAN rates).
      ws.send(Buffer.concat([pre, msg], 4 + msg.length));
      checkBackpressure();
      return;
    }
    batch.push(pre, msg); batchBytes += 4 + msg.length;
    if (!FRAME_BUILDING.has(msg[0]) || batchBytes >= BATCH_MAX) flush();
  }

  // wire type 41 = Error(utf8 text): shown by the viewer instead of a silent
  // teardown that looks like a tab crash.
  const sendError = (text) => {
    try { deliver(Buffer.concat([Buffer.from([41]), Buffer.from(text, "utf8")])); } catch {}
  };

  const sinkServer = net.createServer((conn) => {
    sink = conn;
    conn.setNoDelay(true);
    // Amortized reassembly: collect chunks, concat only once a full message is
    // known to be present (the old concat-per-chunk was O(n²) on big tiles).
    let chunks = [], total = 0, msgLen = -1;
    conn.on("data", (d) => {
      chunks.push(d); total += d.length;
      for (;;) {
        if (msgLen < 0) {
          if (total < 4) return;
          if (chunks[0].length < 4) chunks = [Buffer.concat(chunks, total)];
          msgLen = chunks[0].readUInt32LE(0);
        }
        if (total < 4 + msgLen) return;
        let buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
        let off = 0;
        while (total - off >= 4) {
          const len = buf.readUInt32LE(off);
          if (total - off < 4 + len) break;
          deliver(buf.subarray(off + 4, off + 4 + len));
          off += 4 + len;
        }
        const rest = buf.subarray(off);
        chunks = rest.length ? [rest] : []; total = rest.length; msgLen = -1;
        if (!rest.length) return;
      }
    });
    conn.on("close", () => { try { ws.close(); } catch {} });
    conn.on("error", () => {});
  });
  probe(target.host, target.port).then((reachable) => {
    if (ws.readyState !== ws.OPEN) return;
    if (!reachable) {
      console.log(`[session] target ${target.host}:${target.port} UNREACHABLE from this relay — rejecting session`);
      sendError(`Desktop ${target.host}:${target.port} is unreachable from the relay (no route / RDP port closed).`);
      setTimeout(() => { try { ws.close(4502, "target unreachable"); } catch {} }, 100);
      return;
    }
    sinkServer.listen(0, "127.0.0.1", startBridge);
  });

  function startBridge() {
    const sinkPort = sinkServer.address().port;
    // Per-session resolution from the token's quality tier; env SIZE is only the
    // fallback default (no in-box change needed to switch resolution).
    const size = target.width && target.height ? `${target.width}x${target.height}` : SIZE;
    const args = [
      `/v:${target.host}:${target.port}`, `/u:${target.user}`, `/p:${target.pass}`,
      // Connection type first — seeds FreeRDP's perf baseline + bitrate budget.
      `/network:${target.network}`,
      "/cert:ignore", `/gfx:${GFX}`, "/sound:sys:bridge", "/microphone:sys:bridge",
      // Text clipboard both ways (bridged as wire types 50/51 in tf_channels.c).
      "+clipboard",
      `/size:${size}`, `/log-level:${LOG_LEVEL}`,
    ];
    if (target.domain) args.splice(3, 0, `/d:${target.domain}`);
    const pargs = perfArgs(target.perf);
    args.push(...pargs);

    // Arguments go over a pipe on fd 3, never the command line: /p:<password>
    // would otherwise sit in /proc/<pid>/cmdline — which is world-readable — for
    // the whole session, and show up in `docker top`.
    //
    // Two hard rules from FreeRDP's parser (client/common/cmdline.c):
    //   - /args-from: must be the ONLY argument; it checks `argc == 2`.
    //   - args_from_fp reads ONE ARGUMENT PER LINE and BREAKS on the first empty
    //     line, so a blank entry would silently truncate everything after it.
    // Every arg we build carries a non-empty "/x:" prefix, so this should be
    // unreachable — but a silent truncation would surface as a baffling
    // half-configured session, so refuse loudly instead.
    const blank = args.findIndex((a) => !a || !String(a).trim());
    if (blank !== -1) {
      console.error(`[session] refusing to spawn: empty argument at index ${blank}`);
      sendError("Internal error building the RDP session.");
      setTimeout(() => { try { ws.close(4500, "bad spawn args"); } catch {} }, 100);
      return;
    }
    // SECURITY: one argument per line means a line break INSIDE a value (the
    // password is user-typed and arrives raw) would smuggle in extra FreeRDP
    // arguments — a second /v: past the target allowlist, /drive: sharing this
    // container's filesystem, etc. Refuse any control character outright; never
    // log which field or its value (it's usually the password).
    const injected = args.findIndex((a) => Array.from(String(a)).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127));
    if (injected !== -1) {
      console.error(`[session] refusing to spawn: control character in argument ${injected}`);
      sendError("Invalid connection settings.");
      setTimeout(() => { try { ws.close(4400, "bad credentials format"); } catch {} }, 100);
      return;
    }

    // stderr/stdout inherited -> FreeRDP errors + crash backtraces show up in
    // `docker logs` instead of vanishing (bridge exits are otherwise invisible).
    // fd 3 is the argument pipe the child reads via /args-from:fd:3.
    bridge = spawn(BRIDGE, ["/args-from:fd:3"],
      { env: childEnv(sinkPort),
        stdio: ["ignore", "inherit", "inherit", "pipe"] });
    // Closing the write end is what gives the child EOF — args_from_fp reads
    // until feof, so without the end() it would block forever. EPIPE here just
    // means the child died first; its exit handler already reports that.
    const argPipe = bridge.stdio[3];
    argPipe.on("error", () => {});
    argPipe.end(args.join("\n") + "\n");
    bridge.on("exit", (code, sig) => {
      console.log(`[session] bridge exited code=${code} sig=${sig} (${target.host}:${target.port})`);
      if (code) sendError(`RDP session ended: bridge exited with code ${code}${sig ? ` (signal ${sig})` : ""}.`);
      setTimeout(() => { try { ws.close(); } catch {} }, 100);
    });
    console.log(`[session] spawned bridge -> ${target.host}:${target.port} @ ${size} /network:${target.network} [${pargs.join(" ") || "no-perf-flags"}] (sink ${sinkPort})`);
  }
  ws.on("message", (data) => {
    const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (b.length >= 1 && b[0] === 24) {
      // ClientHello: viewer speaks protocol v2 -> batch frames per WS message.
      // Reply ServerHello(40) so the viewer flips its parser at the same point
      // in the stream. Not forwarded to the bridge.
      if (!batchMode) { batchMode = true; ws.send(Buffer.from([40, 2])); console.log("[session] viewer hello: frame batching on"); }
      return;
    }
    if (!sink) return;
    // The bridge's input reader holds one message in a 64 KiB buffer and DROPS
    // the whole input channel on anything larger — so an oversized viewer message
    // (e.g. a huge clipboard paste) would kill mouse/keyboard for the session.
    // Refuse it here instead; the viewer already caps clipboard text below this.
    if (b.length > VIEWER_MSG_MAX) {
      console.warn(`[session] dropped oversized viewer message type=${b[0]} len=${b.length}`);
      return;
    }
    const out = Buffer.alloc(4 + b.length); // single write: no Nagle split
    out.writeUInt32LE(b.length, 0); b.copy(out, 4);
    sink.write(out);
  });
  // Both 'close' and 'error' can fire for one session, so guard the teardown —
  // otherwise the session counter would be decremented twice and the cap would
  // drift upward until it stopped capping anything.
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    liveSessions--;
    if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
    try { bridge && bridge.kill("SIGTERM"); } catch {}
    try { sinkServer.close(); } catch {}
    try { sink && sink.destroy(); } catch {}
  };
  ws.on("close", (code, reason) => { console.log(`[session] ws closed code=${code} reason=${reason || "-"}`); cleanup(); });
  ws.on("error", (e) => { console.log(`[session] ws error: ${e.message}`); cleanup(); });
}

// ---------------------------------------------------------------------------
// Startup: fail LOUD rather than open. Refusing to boot with no way to authorize
// a session is the whole point — the previous build would start happily with no
// secrets at all and serve the env target to anyone who connected.
// ---------------------------------------------------------------------------
if (!ENC_KEY && !(ALLOW_DEV_JWS && HMAC) && !(ALLOW_ENV_TARGET && ENV_TARGET)) {
  console.error(
    "FATAL: no authorization configured. Set TUNNEL_ENC_KEY (production), or " +
    "explicitly enable a dev mode: BRIDGE_ALLOW_DEV_JWS=1 with TUNNEL_HMAC_SECRET, " +
    "or BRIDGE_ALLOW_ENV_TARGET=1 with RDP_HOST. Refusing to start."
  );
  process.exit(1);
}
if (ALLOW_ENV_TARGET && ENV_TARGET) {
  console.warn(
    `WARNING: BRIDGE_ALLOW_ENV_TARGET=1 — any tokenless connection to this service ` +
    `gets an RDP session to ${ENV_TARGET.host}:${ENV_TARGET.port} with configured ` +
    `credentials. DEV/perf-test only; never enable on a reachable box.`
  );
}
if (ALLOW_DEV_JWS) {
  console.warn("WARNING: BRIDGE_ALLOW_DEV_JWS=1 — JWS tokens carry credentials in the URL. Dev only.");
}
if (ENV_TARGET && !ALLOW_ENV_TARGET) {
  console.log("[auth] RDP_HOST is set but BRIDGE_ALLOW_ENV_TARGET is not — env target is INACTIVE (tokens required).");
}

server.listen(PORT, BIND, () => {
  console.log(`bridge-service on ${BIND}:${PORT} (per-session spawn, isolated, max ${MAX_SESSIONS} sessions)`);
  console.log(`[auth] modes: JWE=${ENC_KEY ? "on" : "off"} devJWS=${ALLOW_DEV_JWS && HMAC ? "on" : "off"} envTarget=${ALLOW_ENV_TARGET && ENV_TARGET ? "ON (dev)" : "off"}`);
  console.log(`[auth] target allowlist (CIDR, resolved+pinned): ${ALLOW_CIDRS.join(",")} ports=${[...ALLOWED_PORTS].join(",")}`);
});
