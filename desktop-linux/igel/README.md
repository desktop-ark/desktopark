# IGEL OS 12 packaging (UMS distribution)

Ships `desktop-linux` to IGEL OS 12 endpoints (12.5.0+, tested on 12.7.6) as a
**Custom App**: a signed `.ipkg` built with IGEL's SDK tool `igelpkg`, imported
into UMS and assigned to devices. The legacy OS 11 "Custom Partition" mechanism
does not apply to OS 12.

## Pipeline

1. **`./igel/build-in-docker.sh`** — rebuilds everything (SDL3, SDL_ttf, LGPL
   FFmpeg, FreeRDP, launcher, conn) in a `debian:bookworm` container. IGEL's SDK
   targets bookworm (`igelpkg build -r bookworm`); binaries from the Ubuntu 24.04
   dev box (glibc 2.39) do NOT run on the device. Artifacts →
   `build-igel/bundle/`, link report → `build-igel/ldd-report.txt`.
   `--fresh` wipes the docker work volume.
2. **`./igel/make-recipe.sh [version]`** — merges `igel/recipe/desktopark/`
   (static recipe) + the bundle into `build-igel/recipe/desktopark-<ver>/` and
   runs `igelpkg build -r bookworm -a x64 -sp -sa` if igelpkg is installed.
3. **Deploy** the resulting `.ipkg`:
   - Iteration: local terminal on the device, as root:
     `igelpkgctl install -rf <path>/desktopark-<ver>.ipkg` (USB/NFS — no UMS
     round-trip).
   - Fleet: import into UMS Web App → Apps ("Download from UMS" mode; ICG/update
     proxy is NOT supported for OS 12 apps), assign app + profile to devices.

## Signing / certificates (OS 12.5.0+, no Developer Edition needed)

- `igelpkg build -sp -sa` signs with the public SDK keys.
- Deploy `IGEL_OS_12_SDK-leaf.crt` via UMS as an *app signing certificate*.
- Copy `IGEL_OS_12_SDK-intermediate.crt` to `/wfs/cmty/im-certs/` on devices, reboot.
- Both certs ship with the SDK (`/usr/share/igelpkg/certs/`).

We don't publish IGEL packages signed with our certificate: build and sign the
`.ipkg` yourself, with the SDK keys above or with an IGEL signing certificate
issued to your organization. If you need help getting your own certificate,
email service@desktop-ark.com and we'll point you in the right direction.

## Getting igelpkg

From the IGEL App Creator Portal (https://appcreator.igel.com, IGEL account
required): either the `igelpkg.tar` docker image (`docker load < igelpkg.tar`)
or the `igel-build-tools-static_*.deb` + `igelpkg_*.deb` pair (Debian-based
machine: `sudo apt install ./igel-build-tools-static*.deb ./igelpkg*.deb`).
Reference: IGEL SDK Reference Manual + IGEL-Community/IGEL-OS-APP-RECIPES.

## On-device layout

- `/services/desktopark/opt/desktopark/{bin,lib,assets}` — read-only payload.
- `/services_rw/desktopark/` — writable partition (`allow_execute` flag):
  `conn.env` (UMS-managed config — the starter `cd`s here so the launcher's
  `$PWD/conn.env` lookup finds it), `openh264/` (Cisco CDN fetch), logs.
  `conn.env` holds ONLY the scoped `DESKTOPARK_DEVICE_TOKEN` (the sole secret) +
  optional `RDP_HOST`/`RDP_PORT`/`RDP_USER` prefills — NEVER `TUNNEL_HMAC_SECRET`
  or `RDP_PASS` (relay is server-brokered, below; the make-recipe secret tripwire
  refuses to package either).
- Session: `data/config/config.param` defines it; the starter script is
  `input/all/config/sessions/desktopark0` (filename = session name + instance).
- OpenH264: `desktopark-openh264.service` (boot oneshot) + starter-script retry
  download Cisco's binary from `ciscobinary.openh264.org` onto the rw partition.
  It must NEVER be inside the .ipkg (patent grant) — make-recipe.sh enforces.

## Relay auth (server-broker — no HMAC secret on the device)

Both Direct (LAN) and Relay ship. Direct needs no secret. Relay is
**server-brokered** and REUSES the exact endpoint desktop-windows already uses
(`/api/tunnel/connect`) — device-authenticated (no user sign-in on IGEL), so the
server ideally needs no new code:

1. The launcher POSTs to the mint URL
   (`https://<your-control-plane>/api/tunnel/connect`) with
   `Authorization: Bearer <DESKTOPARK_DEVICE_TOKEN>` (a static, shared API key),
   the `X-Workspace-Id: <WORKSPACE_ID>` header (MANDATORY), and JSON body
   `{ "host": "<ip>", "port": <n> }`.
2. The server validates the key + workspace, applies target policy, and returns
   the usual `RdpConnectionInfo` (`{ token, tunnelUrl, sessionId, … }`) — the
   `token` is a 60s single-use JWS signed with the fleet `TUNNEL_HMAC_SECRET`,
   which lives ONLY on the server. The client reads `.token` and ignores the rest
   (it uses the baked `DEFAULT_RELAY_URL`).
3. The launcher hands that token to `conn` as `TUNNEL_TOKEN`; `conn` opens the
   WSS tunnel to `DEFAULT_RELAY_URL` with `?token=<jws>` and bridges. `dmz-relay`
   is unchanged — it still just verifies the JWS.

The device holds no minting key, only the shared API key that can *request* a
tunnel (rotate it to revoke the fleet).

**Server prerequisite (minimal):** reusing
`/api/tunnel/connect` means no new route. What IS needed: (a) mint ONE long-lived,
workspace-scoped desktop **bearer token** as the shared `DESKTOPARK_DEVICE_TOKEN`
(the account must be a member of the target workspace), via the existing
desktop-token mechanism or a one-time admin action; (b) confirm the endpoint
accepts that bearer and treats an unknown/unauthorized workspace with a **generic**
error (same status/body/timing — no enumeration), NOT a distinguishing one. Avoid
making X-Workspace-Id mandatory globally on that shared endpoint if it would break
the Windows path (Windows sends it optionally). Until the token is issued, Relay
shows "Couldn't authorize the session"; Direct is unaffected. The dev fallback
(`DESKTOPARK_DEV_SELF_MINT=1` + a `conn.env` `TUNNEL_HMAC_SECRET`) still signs
on-device for local testing and is never shipped.

**Baked-in config** (optional, all non-secret): set `DESKTOPARK_RELAY_URL`,
`DESKTOPARK_MINT_URL`, `DESKTOPARK_DISCONNECT_URL` and `DESKTOPARK_WORKSPACE_ID` in
the build environment and `src/bin/launcher.rs` compiles them in, so a fleet
package needs no endpoint config. Unset = empty = the device `conn.env` must supply
`RELAY_URL` / `MINT_URL` / `WORKSPACE_ID` (it also overrides baked values). The only device
secret is `DESKTOPARK_DEVICE_TOKEN` (the shared API key), on the rw partition.

## Open items / VERIFY on first device

- `igel/` recipe JSONs (`install.json`, `dirs.json`, …) are omitted where the
  template only had empty placeholders — add if `igelpkg build` complains.
- Endpoint egress to `ciscobinary.openh264.org` over HTTPS (camera encode needs it).
  The download is checked against a pinned SHA-256 and refused on mismatch.
  `DESKTOPARK_OPENH264=0` in conn.env (or the UMS session env) disables the fetch
  and the load for the device; users can also switch it off in the launcher.
- X11 vs Wayland session on 12.7.6 + GL/EGL for the launcher's glow backend.
- `curl`/`bunzip2`/`sha256sum` present in the IGEL base (fetch-openh264.sh assumes all three).
- Exact device glibc (`ldd --version`) ≥ 2.36 (bookworm).
