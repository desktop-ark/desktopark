# DesktopArk DMZ Relay (Go)

Unified WebSocket bridge that lives in the DMZ behind nginx. One binary, two
endpoints:

| Path          | Auth                        | Purpose                                     |
|---------------|-----------------------------|---------------------------------------------|
| `/rdp-tunnel` | JWS (HS256 / EdDSA)         | Raw WS ↔ TCP pump for the Tauri desktop app |
| `/guac`       | JWE (dir + A256GCM)         | Guacamole protocol proxy for browsers (legacy key mode only) |
| `/health`     | none                        | `ok\nactive_tunnels=N\n`                    |

`/guac` and `/bridge` serve in-browser sessions. If you don't use them, comment
out their `location` blocks in `nginx.conf`. If you do, put a real TLS cert on
first (see the nginx.conf header).

## Deploy

The deploy flow assumes no inbound SSH to the relay host: you push a build to
Azure Blob and the box pulls it.

```powershell
# 1. on a dev machine - tidy, cross-compile linux/amd64, bundle, upload
cd dmz-relay
.\publish-relay.ps1
```

```bash
# 2. on the DMZ box - download, verify sha256, swap binary, restart
cd /opt/desktopark-deploy && sudo bash install-relay.sh
```

Neither script takes options. First-time box setup, plus rollback via
`RELAY_VERSION`, are documented in the header of `install-relay.sh`.
`uninstall-relay.sh` reverses the install.

For a plain local build (no deploy): `go build -o relay .`

## Key modes: eddsa vs legacy

The relay runs in exactly one key mode, picked at startup and logged
(`key mode: eddsa (relayId=...)` / `key mode: legacy`). Key material is never logged.

- **eddsa** (`TUNNEL_VERIFY_PUBKEY` set) — for relays on boxes you don't fully
  control. The web app signs raw-tunnel tokens with an Ed25519 private key that
  never leaves the control plane; the relay holds only the public key, so a compromised box **cannot
  mint tokens**. Tokens must be `alg: EdDSA` with `aud` exactly equal to
  `RELAY_ID`, so a token for one relay is useless on another. Only
  `/rdp-tunnel` works: `/guac`, `/bridge` sessions and `/ironrdp` need the
  shared JWE key and answer 403 (`endpoint unavailable in eddsa key mode` in
  the log). Bridge static assets are still served.
- **legacy** (otherwise) — relays you run next to the control plane. Shared `TUNNEL_HMAC_SECRET` (HS256)
  + `TUNNEL_ENC_KEY` (JWE). Anyone holding these can forge sessions.

There is no alg fallback in either direction: eddsa accepts only EdDSA, legacy
only HS256. Mixing the two variable sets is refused at startup.

| Variable               | Mode   | Notes                                                                 |
|------------------------|--------|-----------------------------------------------------------------------|
| `TUNNEL_VERIFY_PUBKEY` | eddsa  | Standard base64 of the RAW 32-byte Ed25519 public key. Selects eddsa. |
| `RELAY_ID`             | eddsa  | This relay's UUID from the web app; must equal every token's `aud`.   |
| `RELAY_MACHINE_KEY`    | eddsa  | Optional session-callback key (`x-internal-secret`), paired with `WEB_BASE_URL`. |
| `TUNNEL_HMAC_SECRET`   | legacy | Refused in eddsa mode.                                                |
| `TUNNEL_ENC_KEY`       | legacy | Refused in eddsa mode.                                                |
| `VDI_INTERNAL_SECRET`  | legacy | Session-callback key, paired with `WEB_BASE_URL`. Refused in eddsa.   |
| `WEB_BASE_URL`         | both   | Session open/close callback target; needs the mode's callback key.    |

`install-relay.sh` accepts either set from its `.env` (never both) and writes
it to `/etc/desktopark-relay/relay.env`.

## Environment variables

| Variable                        | Required | Default             | Notes                                                                 |
|---------------------------------|----------|---------------------|-----------------------------------------------------------------------|
| `TUNNEL_HMAC_SECRET`            | legacy   | —                   | HS256 secret for raw-mode JWS. Must be ≥ 32 chars.                    |
| `TUNNEL_ENC_KEY`                | legacy   | —                   | base64 of 32 raw bytes. A256GCM key for JWE direct encryption.        |
| `RELAY_PORT`                    | no       | `8765`              |                                                                       |
| `RELAY_BIND`                    | no       | `127.0.0.1`         | Keep loopback; nginx is the public surface.                           |
| `TUNNEL_HOST_ALLOWLIST_CIDRS`   | no       | RFC1918 + loopback  | Comma-separated CIDRs. Applies to every endpoint. Narrow it in prod.  |
| `TUNNEL_ALLOWED_PORTS`          | no       | `3389`              | Comma-separated.                                                      |
| `RELAY_MAX_TUNNELS`             | no       | `100`               | Combined cap for both endpoints.                                      |
| `GUACD_HOST`                    | no       | `127.0.0.1`         | guacd upstream for `/guac`.                                           |
| `GUACD_PORT`                    | no       | `4822`              |                                                                       |

The relay refuses to start if the chosen mode's keys are missing or invalid
(legacy: `TUNNEL_HMAC_SECRET` / `TUNNEL_ENC_KEY`; eddsa: `TUNNEL_VERIFY_PUBKEY`
/ `RELAY_ID`) — no silent fallbacks.

It also refuses to start if the removed `TUNNEL_HOST_ALLOWLIST_REGEX` is still
set. That variable was a *prefix* match, so `10.attacker.com` satisfied `^10\.`
and then resolved to whatever public address the attacker served. Destinations
are now parsed and range-checked against CIDRs, and the vetted address is
**pinned** — the relay dials that address rather than re-resolving the name, so
a second DNS answer can't redirect an already-approved connection.

Generate an encryption key:

```bash
openssl rand -base64 32
```

## systemd unit

Example `/etc/systemd/system/desktopark-relay.service`:

```ini
[Unit]
Description=DesktopArk DMZ Relay
After=network.target guacd.service

[Service]
Type=simple
User=desktopark-relay
WorkingDirectory=/opt/desktopark-relay
ExecStart=/opt/desktopark-relay/relay
Restart=on-failure
RestartSec=2
Environment=RELAY_BIND=127.0.0.1
Environment=RELAY_PORT=8765
Environment=TUNNEL_HMAC_SECRET=<32+ chars>
Environment=TUNNEL_ENC_KEY=<base64 of 32 bytes>
Environment=GUACD_HOST=127.0.0.1
Environment=GUACD_PORT=4822
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
```

## Logs

Format matches the Node relay so existing dashboards keep working:

```
[RELAY] 2025-04-09T12:34:56.789Z [INFO] tunnel opened [abcd1234] → 10.1.2.3:3389 {"activeTunnels":4,...}
```

## Dependencies

- `github.com/coder/websocket` — small, context-aware WS library
- `github.com/go-jose/go-jose/v4` — JOSE (JWS + JWE)

Both are mature, widely used, and auditable.
