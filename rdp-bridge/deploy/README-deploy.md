# WASM RDP route — DMZ deploy (build from source, on the box)

An **isolated** container for the client-side-WASM-decode RDP route. It runs the
native `rdp-bridge` (FreeRDP) + a small WS service that spawns one bridge per
browser session. **It does not touch guacd or the relay** — separate container,
separate port (`:8090`), separate lifecycle. Roll back = `docker compose down`.

## How it deploys: `git pull` + `docker build` on the box

Nothing prebuilt is shipped and **no image is copied**. The FreeRDP + bridge
source is in the repo, so on the DMZ box you just pull and build:

```bash
cd ~/desktopark            # the repo, on the DMZ box
git pull

# The image copies rdp-bridge/deploy/web/, which needs the WASM decoder built first
# (output is git-ignored; see rdp-bridge/wasm-decoder/build.sh).
docker run --rm -v "$PWD":/src -w /src emscripten/emsdk:6.0.1 \
  bash rdp-bridge/wasm-decoder/build.sh

cd rdp-bridge/deploy

# Production: the same JWE key the relay uses. The service REFUSES TO START
# without an authorization mode configured — that is deliberate (see Security).
cat > .env <<EOF
TUNNEL_ENC_KEY=<same base64 32-byte key as the relay's TUNNEL_ENC_KEY>
EOF

docker compose up -d --build      # builds FreeRDP + bridge from source, then runs
docker logs -f rdp-bridge-wasm
# open https://<relay-host>/bridge/?token=<JWE>  → interactive desktop
```

The service binds **127.0.0.1:8090**, not `0.0.0.0`. Reach it through the relay
(`https://<relay>/bridge/`), which terminates TLS and verifies the token. For a
local perf test, tunnel instead of publishing the port:
`ssh -L 8090:127.0.0.1:8090 <dmz-box>`.

The **first** build is slow (it compiles FreeRDP ~5-10 min); Docker **layer-caches**
it, so later bridge-only changes rebuild in seconds. `network_mode: host` gives the
bridge the same LAN reachability guacd already has — it connects straight to the
Windows host (the real-performance topology, no WAN hop).

## What gets built (from `deploy/Dockerfile`)
- **Stage 1** compiles FreeRDP 3.26 (reproducing the desktop-linux config, GUI
  off) + the bridge, from the repo source in the build context.
- **Stage 2** is a slim runtime: `apt` pulls the runtime deps, our freshly-built
  libs are dropped in, `nodejs` runs the WS service.
- Build context is the **repo root** (`context: ../..`); `.dockerignore` trims it
  to just `FreeRDP/` + `rdp-bridge/`.

> Couldn't be build-tested off-box (no Docker on the build host), so the first
> `docker build` on the DMZ may surface a missing `-dev` package or cmake flag —
> the Dockerfile fails loudly (ldd self-check) so it's a quick fix, not a mystery.

## Fleet: build once, or build per box
- **Simplest now:** on each relay box, `git pull && docker compose up -d --build`.
  Isolated, guacd untouched, no image copying. Loop it over boxes with ssh.
- **At scale:** build once, `docker push` to a registry (e.g. ghcr.io), and other
  boxes `docker compose pull && up -d` (no per-box compile). Same compose file.

## DMZ relay box — provision once, update forever (no repo/ssh/scp needed)

The build box only ever pushes the image to ACR. Each DMZ box carries its own
config, created **once** when the box is provisioned (a human is on the box for
guacd/relay setup anyway). After that, updates are box-local and identical on
every box.

**Provision (once per box):**
```bash
sudo mkdir -p /opt/rdp-bridge && cd /opt/rdp-bridge
docker login <your-registry>.azurecr.io   # registry credentials; cached on the box

cat > bridge.env <<'EOF'
PORT=8090
TUNNEL_ENC_KEY=<this box's key — same base64 32-byte key the web app uses>
EOF
chmod 600 bridge.env

cat > docker-compose.yml <<'EOF'
services:
  rdp-bridge-wasm:
    image: <your-registry>.azurecr.io/rdp-bridge-wasm:latest
    container_name: rdp-bridge-wasm
    restart: unless-stopped
    network_mode: host
    env_file: bridge.env
EOF

docker compose up -d
```

**Update (every deploy, any box):**
```bash
cd /opt/rdp-bridge && docker compose pull && docker compose up -d
```
`up -d` recreates the container only when the image digest changed; env/config
are untouched. Rollback = point `image:` at a previous tag and `up -d` again.

**Tagging:** push a dated tag alongside `latest` so rollback is trivial:
```bash
docker tag  <acr>/rdp-bridge-wasm:latest <acr>/rdp-bridge-wasm:YYYY-MM-DD
docker push <acr>/rdp-bridge-wasm:YYYY-MM-DD
```

## Security model

`/bridge` is published by nginx, so both the relay and the bridge service
authorize every session independently.

**Relay** (`dmz-relay/bridge.go`) — a session upgrade on `/bridge` runs the same
gauntlet as `/guac`: JWE verify → host allowlist → port allowlist → single-use
nonce → concurrency slot. Static viewer assets are proxied without consuming the
nonce (the page needs it for the socket it then opens).

**bridge-service** re-verifies the same token independently — it shares the host
netns, so it cannot assume traffic came via the relay. It requires `exp` and
`jti`, re-applies the host/port allowlist, caps concurrent sessions, and compares
the dev-JWS HMAC in constant time. With no authorization mode configured it
**refuses to start** rather than falling open.

There is **no fallback**: a token that is present but invalid is always refused,
never downgraded to another mode or to an env target.

### Token
The web app mints the same guac-format JWE the `/guac` path uses (`dir` + `A256GCM`
under `TUNNEL_ENC_KEY`), claims `{sub, jti, wsp, host, port, iat, exp, rdp:{
username, password, width, height }}`, and opens the viewer at
`https://<relay>/bridge/?token=<JWE>`. The viewer forwards that token to its
WebSocket. Tokens are single-use — mint one per session.

`vmId` (Hyper-V GUID) targets are rejected on this endpoint; use a resolved IP.

### Dev modes — explicitly gated, never on a reachable box
- `BRIDGE_ALLOW_ENV_TARGET=1` + `RDP_HOST/USER/PASS` — tokenless sessions to one
  hardcoded desktop. Any connection that reaches the
  service gets a desktop. Use only behind an SSH tunnel.
- `BRIDGE_ALLOW_DEV_JWS=1` + `TUNNEL_HMAC_SECRET` — HS256 JWS tokens, which carry
  credentials base64'd in the URL.

Setting the values without the matching `BRIDGE_ALLOW_*` flag does nothing; the
flag state is logged at startup.

## Frame pacing / protocol v2

The old fixed-FPS pacing (sleep in the bridge that delayed the frame-ack) is
replaced by **browser-driven acks**: the viewer sends a tiny ack (wire type 22)
after painting each frame, the bridge forwards it to the RDP server as the GFX
frame-acknowledge, and the server's own flow control adapts the frame rate to
real end-to-end throughput — same mechanism that makes the native client smooth.
`BRIDGE_MAX_FPS` now only applies as a legacy fallback for viewers that never
send acks.

The WS protocol negotiates upward, old/new pieces interoperate:
- viewer → service `[24, 2]` **ClientHello** on connect; service replies
  `[40, 2]` **ServerHello** and from then on batches all bridge messages as
  `[u32 len][msg]` records, flushed once per frame (one WS message per frame
  instead of one per tile).
- No hello (old viewer) → legacy one-message-per-tile stream + fixed-FPS pacing.
- The service also pauses the bridge sink socket whenever `ws.bufferedAmount`
  exceeds 1 MB (WAN backlog guard) and sets TCP_NODELAY on both sockets.

## Verify isolation
```bash
docker ps            # guacd-wave2 untouched; new: rdp-bridge-wasm
docker compose down  # removes ONLY our container; guacd keeps running
```
