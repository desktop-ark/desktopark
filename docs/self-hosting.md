# Self-hosting DesktopArk

This guide takes you from an empty network to users connecting to pooled desktops. Start with [Choose your setup](#choose-your-setup): an on-prem install where everyone is on the internal network skips the relay and needs no cloud services at all. Then work through the steps in order.

> **Status:** DesktopArk is early-stage software. Hyper-V and Proxmox pools are the most mature paths. Read [Known limitations](#known-limitations) before you plan a production rollout.

## Contents

1. [How it fits together](#how-it-fits-together)
2. [Choose your setup](#choose-your-setup)
3. [What you need](#what-you-need)
4. [Step 1: Database](#step-1-database)
5. [Step 2: Control plane](#step-2-control-plane)
6. [Step 3: Sign-in and your first workspace](#step-3-sign-in-and-your-first-workspace)
7. [Step 4: Relay (optional)](#step-4-relay-optional)
8. [Step 5: Hypervisor agents](#step-5-hypervisor-agents)
9. [Step 6: Golden images and pools](#step-6-golden-images-and-pools)
10. [Step 7: Clients](#step-7-clients)
11. [Optional services](#optional-services)
12. [Upgrading](#upgrading)
13. [Security checklist](#security-checklist)
14. [Troubleshooting](#troubleshooting)
15. [Known limitations](#known-limitations)

## How it fits together

```mermaid
flowchart LR
  C["Clients<br/>Windows · Linux · IGEL"] -- "HTTPS: sign-in, lease" --> W["Control plane<br/>web/ + Postgres"]
  C -- "WSS :443 + short-lived token" --> R["Relay<br/>dmz-relay/"]
  R -- "RDP :3389" --> D["Desktops"]
  A["Agents<br/>Hyper-V · Proxmox"] -- "HTTPS outbound:<br/>check-in, jobs, results" --> W
  A -- "manage VMs" --> H["Hypervisors"]
  H --- D
  R -. "session events" .-> W
  C -. "RDP :3389 direct (LAN)" .-> D
```

- **Control plane** (`web/`): a Next.js app with a Postgres backend. It runs the portal and the admin console, decides which desktop a user gets, and issues connection tokens. It never connects to desktops itself.
- **Relay** (`dmz-relay/`, optional): the only internet-facing piece. It checks a client's token and carries the RDP session to the desktop, so desktops never expose RDP to the internet. Clients that can reach a desktop directly on the LAN don't use it.
- **Agents** (`hyperv-remote-agent/`, `proxmox-agent/`, `morpheus-agent/`): run next to each hypervisor and only make outbound calls. They poll the control plane for jobs (clone, power, delete) and report inventory back.
- **Clients**: native apps for Windows and Linux/IGEL, plus in-browser sessions.

## Choose your setup

**The relay is optional.** It exists for one job: carrying RDP sessions to users who are *outside* your network, without opening RDP to the internet. Native clients that can reach a desktop's RDP port directly (on the office LAN, or over your VPN) connect straight to it. If all your users are inside, skip the relay entirely.

| | On-prem, LAN only | Remote access | In-browser sessions |
|---|---|---|---|
| Who it's for | Everyone is on the internal network or VPN | Users connect from outside, no VPN | Users without a native client |
| Relay (Step 4) | **Skip** | Required | Required, in `legacy-hs256` mode, plus guacd or the WASM bridge |
| Sign-in | Local username/password | Microsoft Entra ID | Microsoft Entra ID |
| Pool session routing | `Direct only` (or `Auto`) | `Auto` or `Relay only` | Browser always uses the relay |
| Cloud services | **None** | None required | None required |
| Clients | Windows, Linux, IGEL: users pick a pool and get a free desktop | Same as LAN only | Any modern browser |

**Minimum on-prem install:** Postgres, the control plane on an internal server, one agent per hypervisor cluster, and the native clients. That's Steps 1, 2, 3 (local accounts), 5, 6 and 7. No relay, no Entra app, no Azure services.

### What to download

Everything below is published with each [release](https://github.com/desktop-ark/desktopark/releases/latest): container images on ghcr.io and files on the release page. Nothing needs to be built unless you want to.

| Part | Get it as | What it does | Who needs it |
|---|---|---|---|
| Control plane | Image `ghcr.io/desktop-ark/desktopark-web` | The web app and API: sign-in, pools, users, settings, handing out desktops | **Everyone** (plus a Postgres server) |
| Hypervisor agent | `desktopark-hyperv-agent-…-windows-amd64.zip`, `desktopark-proxmox-agent-…-linux-amd64.tgz` or `desktopark-morpheus-agent-…-linux-amd64.tgz` | Creates, powers and deletes desktops on your hypervisor | **Everyone**, one per cluster |
| Desktop clients | `desktopark-windows-…-setup.exe` / `.msi` (or the `-offline` versions), `desktopark-linux-…-x86_64.tgz` | The app users open to get a desktop | Users of the native apps |
| Relay | `desktopark-relay-…-linux-amd64.tgz` (systemd install, Step 4), or image `ghcr.io/desktop-ark/desktopark-relay` | Carries sessions for users outside your network, without a VPN | Only for remote users |
| Browser engine (Guacamole) | Image `ghcr.io/desktop-ark/desktopark-guacd` | Shows a desktop inside a web browser | Only for in-browser sessions |
| Browser engine (WASM) | Image `ghcr.io/desktop-ark/desktopark-rdp-bridge` | Same job with a faster engine; pick this one or guacd | Only for in-browser sessions |

In short:

- **Office LAN only:** the control plane, Postgres, an agent and the desktop clients.
- **Remote users too:** add the relay.
- **Browsers, no app installed:** add the relay plus one browser engine.

How session routing works (set per pool under **Edit pool → Session routing**):

- **Auto** (default): the client probes the leased desktop's IP and dials it directly only if the RDP certificate it presents names that exact desktop. Otherwise, or if the desktop isn't reachable, the session goes through the relay. Office users go direct while remote users get the relay, with no configuration on their side.
- **Direct only**: always dial the desktop directly, never use the relay. Best for LAN-only installs: a failure shows up as an error instead of a relay attempt that can't work.
- **Relay only**: always tunnel through the relay. This is a routing policy, not a security boundary: users on the LAN can still reach port 3389 unless your network blocks it.

You can add a relay later without reinstalling anything: register it (Step 4) and switch pools to `Auto`.

## What you need

| Piece | Requirement |
|---|---|
| Postgres | 13 or newer (for `gen_random_uuid()`) |
| Control plane host | Node.js 20.9+ behind an HTTPS reverse proxy, or Vercel. HTTPS is required even on a LAN (an internal CA certificate is fine). |
| Agent hosts | Windows Server for Hyper-V; a small Linux VM for Proxmox |
| A sign-in method | Local username/password accounts (on-prem), or a Microsoft Entra ID app registration |
| Relay host (optional) | A Debian/Ubuntu VM in your DMZ, reachable from the internet on 443. Only for remote access or in-browser sessions. |
| Build tools | Only if you build from source: Go 1.25+ (agents, relay), Node + Rust (clients), Docker (WASM decoder). Releases ship prebuilt agents, relay and container images. |

## Step 1: Database

The control plane uses two databases on the same Postgres server, with the same credentials. Both names are fixed:

- `desktop_auth`: system data (accounts, workspaces, members, keys, audit).
- `desktop`: workspace data (pools, desktops, jobs, sessions). All workspaces share it and are kept apart by a workspace column.

```bash
createdb desktop_auth
createdb desktop

# Run the full schema against BOTH databases.
psql -v ON_ERROR_STOP=1 "postgres://USER:PASS@HOST:5432/desktop_auth" -f web/bigdata/def.sql
psql -v ON_ERROR_STOP=1 "postgres://USER:PASS@HOST:5432/desktop"      -f web/bigdata/def.sql
```

`def.sql` groups its tables under "system" and "tenant" headings, but a few tables live in the other database at runtime. Running the whole file against both databases is the simplest way to get every table in place. Tables that end up unused in one database are harmless. Commented-out blocks are migration history from earlier versions; leave them commented.

Use a dedicated database role for the app, and require TLS (`?sslmode=require` or stricter) if the database isn't on the same host.

## Step 2: Control plane

### Configure

Copy `web/.env.example` to `web/.env.local` (or put the values in your host's environment) and fill it in. The file explains every variable. The essentials:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Connection string to `desktop_auth` |
| `AUTH_SECRET` | Session signing secret: `openssl rand -base64 32` |
| `AUTH_URL` | The public HTTPS URL of the app |
| Sign-in method | `AUTH_LOCAL_LOGIN_ENABLED=true` (on-prem) and/or Entra (`AUTH_MICROSOFT_*` + `ALLOWED_ENTRA_TENANT_IDS` + `ALLOWED_EMAIL_DOMAINS`) |
| `MFA_ENCRYPTION_KEY` | Encrypts TOTP secrets: `openssl rand -hex 32` |
| `VDI_INTERNAL_ALLOWED_IPS` | The agents' (and relays') egress IPs or CIDRs. Unset blocks every agent and relay; `0.0.0.0/0` allows any address (machine keys still apply) |
| `TUNNEL_SIGNING_KEY` | Only with a relay. Signs relay tokens: `openssl genpkey -algorithm ed25519 -outform DER \| base64 -w0` |
| `DESKTOPARK_SOURCE_URL` | Where users get the source of the version you run (AGPL-3.0); the app links to it at `/source`. The release image sets it for you. If you modify DesktopArk, point it at your own source. |

The app refuses to start with no sign-in method, a half-configured one, or no `DESKTOPARK_SOURCE_URL`. That's deliberate. Configuration is read when the server starts, never at build time, so one build serves every install.

### Run

**Prebuilt image (recommended).** Every release publishes a container image:

```bash
docker run -d --name desktopark-web -p 3000:3000 --env-file web.env   ghcr.io/desktop-ark/desktopark-web:<version>
```

**From source.** Needs Node.js 20.9+. Set `DESKTOPARK_SOURCE_URL` yourself.

```bash
cd web
npm ci
npm run build
npm run start        # listens on :3000
```

Put it behind a reverse proxy (nginx, Caddy, a cloud load balancer) that:

- **Terminates HTTPS.** Session cookies are Secure-only, so over plain HTTP every sign-in bounces back to the login page.
- **Overwrites `X-Forwarded-For`** with the real client IP. The agent IP allowlist and the rate limiter trust its leftmost entry, so a proxy that passes a client-supplied value through lets callers spoof their IP.

API rate limits (Quick Connect, pool leasing, relay token minting, native-app sign-in, Azure discovery) are counted in Postgres (`rate_limit_buckets`), so they need no extra service. Tune them in `web/lib/rate-limits.ts`.

The app also runs on Vercel unchanged.

## Step 3: Sign-in and your first workspace

### Option A: Username and password (on-prem)

The simplest option, and no external identity provider or cloud service is involved.

> **⚠️ Warning: only for instances on a private network.** **Never expose an instance with `AUTH_LOCAL_LOGIN_ENABLED=true` to the public internet.** Password sign-in has brute-force throttling, but it's still a password on a login page. For anything internet-facing, use Entra ID (Option B), and turn on MFA for local accounts either way.

1. Set `AUTH_LOCAL_LOGIN_ENABLED=true` in the control plane's environment.
2. Create an account. The password is prompted, never passed as an argument:

   ```bash
   cd web
   node --env-file=.env.local scripts/local-account.mjs create admin admin@example.com
   ```

3. To manage accounts later:

   ```bash
   node --env-file=.env.local scripts/local-account.mjs list
   node --env-file=.env.local scripts/local-account.mjs reset-password admin
   node --env-file=.env.local scripts/local-account.mjs disable admin
   ```

How local accounts behave:

- **Brute-force throttling:** after 10 failed attempts from one IP in 5 minutes, or 5 failed attempts on one username in 15 minutes, sign-in is refused until the window passes. It's counted in Postgres. Tune it in `web/lib/local-login-limits.ts`.
- **Audit:** every attempt is recorded in `auth_attempts`.
- **Disable and reset:** disabling an account, or resetting its password, ends its existing sessions within about 5 minutes. Disabling is a soft delete, so nothing is removed.
- **Identity:** the email you give is the account's identity for workspace membership. Workspace invites by email work the same as for Entra users.

### Option B: Microsoft Entra ID (internet-facing)

1. In Entra ID, create an app registration (single tenant is recommended).
2. Add a **Web** redirect URI: `https://<your host>/api/auth/callback/microsoft-entra-id`.
3. Create a client secret.
4. Set `AUTH_MICROSOFT_CLIENT_ID`, `AUTH_MICROSOFT_CLIENT_SECRET` and `AUTH_MICROSOFT_TENANT_ID` (your tenant GUID).
5. Set `ALLOWED_ENTRA_TENANT_IDS` to your tenant GUID (comma-separate several). Only users from these tenants can sign in. The app won't start without it.
6. Set `ALLOWED_EMAIL_DOMAINS` to the domains allowed to sign in. Empty means nobody can.

Users need an `email` claim on their account. You can enable both options at once.

### Create the workspace

Sign in. A user with no workspace is asked to create one and becomes its **admin**. To add teammates, invite them under **Settings → Members** before their first sign-in, so they join your workspace instead of creating their own.

Then open **Settings → Security** and require MFA for the workspace.

## Step 4: Relay (optional)

> **Skip this step if all your users are on the internal network or VPN.** Native clients then connect to desktops directly; set your pools' session routing to `Direct only` in Step 6. You need the relay only for users outside the network, or for in-browser sessions. See [Choose your setup](#choose-your-setup).

The relay terminates client connections in your DMZ and carries RDP to desktops on your internal network.

### 4a. Register the relay in the control plane

1. Go to **Settings → Connection → Relays** and add a relay. The WSS base URL is the public address clients will use, for example `wss://relay.example.com`. Leave **Token mode** on *Native clients only* (`eddsa`): the relay holds only a public key and can't mint tokens itself. Pick *Native + in-browser sessions* (`legacy-hs256`) only if you want in-browser sessions (see below); you can upgrade a legacy relay to `eddsa` later, but not back.
2. Under **Settings → Connection → Machine keys**, mint a **relay** key for it. The page shows `RELAY_ID`, `TUNNEL_VERIFY_PUBKEY`, `WEB_BASE_URL` and `RELAY_MACHINE_KEY` **once**, so copy them now.

### 4b. Get the bundle

**Prebuilt (recommended):** download `desktopark-relay-<version>-linux-amd64.tgz` from the [latest release](https://github.com/desktop-ark/desktopark/releases/latest) and check it against `SHA256SUMS`. It's the bundle itself, and it also contains `install-relay.sh` and `uninstall-relay.sh`; rename it to `dmz-relay.tgz` to match the commands below.

**From source** (Go 1.25+):

```bash
cd dmz-relay
GOOS=linux GOARCH=amd64 go build -o relay .
tar -czf dmz-relay.tgz relay nginx.conf desktopark-relay.service
```

### 4c. Install on the relay host

Copy `install-relay.sh`, `uninstall-relay.sh` and `dmz-relay.tgz` to the relay host, for example into `/opt/desktopark-deploy`, then:

```bash
cd /opt/desktopark-deploy
sudo bash install-relay.sh      # first run writes a .env template and stops
```

Edit the generated `.env`:

```bash
RELAY_BUNDLE=/opt/desktopark-deploy/dmz-relay.tgz
# Clear the RELAY_BLOB_SAS_URL line: set exactly one of the two.

# eddsa mode: paste the values from step 4a
TUNNEL_VERIFY_PUBKEY=...
RELAY_ID=...
WEB_BASE_URL=https://desktopark.example.com
RELAY_MACHINE_KEY=...

# TLS: use a real certificate in production
RELAY_TLS_MODE=letsencrypt        # or: provided / selfsigned
RELAY_DOMAIN=relay.example.com
RELAY_LE_EMAIL=ops@example.com
```

Run `sudo bash install-relay.sh` again. It installs nginx, fail2ban, the `desktopark-relay` systemd service and the TLS certificate.

| TLS mode | When to use it |
|---|---|
| `letsencrypt` | A public DNS name pointing at the relay. Needs inbound **:80** for the HTTP-01 challenge, as well as 443. |
| `provided` | Your own certificate: set `RELAY_TLS_CERT` / `RELAY_TLS_KEY`. |
| `selfsigned` | Testing only (needs `RELAY_CERT_CN`). The native clients accept it; browsers don't. |

### Relay network rules

- **Inbound:** 443 from the internet, plus 80 if you use Let's Encrypt. The installer prints suggested `ufw` rules but doesn't enable the firewall for you.
- **Outbound:** RDP (3389) to your desktop subnets, and HTTPS to the control plane for session events.
- **Allowed targets:** the relay only connects to private ranges by default. Narrow `TUNNEL_HOST_ALLOWLIST_CIDRS` to your desktop subnets in `/etc/desktopark-relay/relay.env`.
- **Health check:** `https://relay.example.com/relay-health`. Logs: `journalctl -u desktopark-relay`.

### In-browser sessions (optional)

In-browser sessions run one of two engines on the relay host: guacd (Guacamole) or the WASM bridge. They only work with relays in `legacy-hs256` mode (choose *Native + in-browser sessions* when you add the relay), which needs `TUNNEL_HMAC_SECRET` and `TUNNEL_ENC_KEY` set in both the control plane and the relay. `eddsa` relays serve native clients only.

Run the prebuilt image on the relay host. Both listen on loopback only, where the relay expects them (guacd on `127.0.0.1:4822`, the bridge on `127.0.0.1:8090`; override with the relay's `GUACD_HOST`/`GUACD_PORT` and `BRIDGE_URL`):

```bash
# Guacamole engine
docker run -d --name guacd --restart unless-stopped -p 127.0.0.1:4822:4822   ghcr.io/desktop-ark/desktopark-guacd:<version>

# WASM engine (host networking so it reaches your desktops; TUNNEL_ENC_KEY = the relay's)
docker run -d --name rdp-bridge --restart unless-stopped --network host   -e PORT=8090 -e BRIDGE_BIND=127.0.0.1 -e TUNNEL_ENC_KEY=<same key as the relay>   ghcr.io/desktop-ark/desktopark-rdp-bridge:<version>
```

Then fill in the relay's **Guacamole URL** (`wss://<relay host>/guac`) and/or **WASM bridge URL** (`wss://<relay host>/bridge`) under **Settings → Connection → Relays**. The release image of the control plane already contains the browser-side WASM decoder.

**Building from source instead:** `guacamole-server/Dockerfile.wave2` and `rdp-bridge/deploy/` (see `rdp-bridge/deploy/README-deploy.md`). The WASM path also needs `rdp-decoder.js` + `rdp-decoder.wasm`, an Emscripten build of FreeRDP's codecs (source in `rdp-bridge/wasm-decoder/`). Build it once before building the web app or the bridge image:

```bash
docker run --rm -v "$PWD":/src -w /src emscripten/emsdk:6.0.1   bash rdp-bridge/wasm-decoder/build.sh
```

It copies the output into `web/public/wasm-rdp2/` and `rdp-bridge/deploy/web/` (both git-ignored). guacd sessions and the native clients don't need it.

## Step 5: Hypervisor agents

Agents make **outbound HTTPS calls only**. They check in to the control plane, claim jobs and report results, so no inbound ports are needed.

### Mint an agent key

Under **Settings → Connection → Machine keys**, mint an **agent** key for each cluster. The page shows an env block with `AGENT_WEB_URL`, `AGENT_WORKSPACE`, `AGENT_DB_IDENTIFIER`, `AGENT_CLUSTER_ID` and `AGENT_INTERNAL_SECRET`.

The cluster ID on the key must match what the agent reports, or its check-ins are rejected with 403:

- **Hyper-V:** the host name (standalone) or the failover cluster name.
- **Proxmox:** `AGENT_CLUSTER_ID` if set, otherwise the Proxmox cluster name, otherwise `PROXMOX_NODE`.

Add the agent's egress IP to `VDI_INTERNAL_ALLOWED_IPS` on the control plane.

### Hyper-V (`hyperv-remote-agent/`)

**Where it runs:** on a cluster node, or on a separate Windows Server managing the cluster over WinRM (`-remote-exec`). Run one agent service per cluster.

**Prerequisites:**

- The Hyper-V PowerShell module, plus the Failover Clustering module for clusters.
- A domain service account that is a Hyper-V admin on the nodes. For offline domain join it also needs "Create Computer Objects" on the target OU.
- When managing remotely: WinRM to every node, and line of sight to a domain controller.

**Get it:** download `desktopark-hyperv-agent-<version>-windows-amd64.zip` from the [latest release](https://github.com/desktop-ark/desktopark/releases/latest). The exe and `install-agent.ps1` are signed by RDD Software Inc. To build from source instead (Go 1.25+), run `.\build.ps1` in `hyperv-remote-agent/`.

**Install** (elevated):

```powershell
.\hyperv-remote-agent.exe install `
  -api-key "<random secret>" `
  -vhd-base "C:\ClusterStorage\Volume1\VMs" `
  -template-base "C:\ClusterStorage\Volume1\Templates" `
  -switch "<your external vSwitch>" `
  -cluster -cluster-name "<CLUSTER>" `
  -account "CORP\svc-vdi-agent" -password "<password>" `
  -worker `
  -web-url "https://desktopark.example.com" `
  -internal-secret "<AGENT_INTERNAL_SECRET from the key>" `
  -workspace "<AGENT_WORKSPACE>" `
  -db-identifier "<AGENT_DB_IDENTIFIER>"
```

- Run `.\hyperv-remote-agent.exe install -h` for every flag: remote execution, the guest admin account for PowerShell Direct, AD cleanup, Service Bus wake, TLS for the local API.
- Use the `install` subcommand. `install-agent.ps1` doesn't set the worker options, so an agent installed with it never provisions anything.
- Logs: `%ProgramData%\DesktopArk\<service>\agent.log`.
- The agent's local API binds to `127.0.0.1:5500` by default. Binding it to another address requires `-tls-cert`/`-tls-key`.

### Proxmox (`proxmox-agent/`)

**Where it runs:** a small Linux VM off the cluster. It talks to the Proxmox REST API only.

**API token:** create a token and grant the privileges the agent uses: `VM.Allocate`, `VM.Clone`, `VM.Config.*`, `VM.PowerMgmt`, `VM.Audit`, `VM.GuestAgent.*` (or `VM.Monitor` on Proxmox 8), `Datastore.AllocateSpace`, `Datastore.Audit` and `Sys.Audit`.

> With **privilege separation** on (the default), a token's effective permissions are the *intersection* of the token's and its user's. Grant the role to both the user and the token, or the API returns empty lists instead of errors.

**Get it:** download `desktopark-proxmox-agent-<version>-linux-amd64.tgz` from the [latest release](https://github.com/desktop-ark/desktopark/releases/latest) and unpack it in your home directory on the agent VM. It creates `~/proxmox-agent/` with the binary and the installer. To build from source instead (Go 1.25+): `GOOS=linux GOARCH=amd64 go build -o proxmox-agent-linux .` in `proxmox-agent/`.

**Install:** put `agent.env` in `~/proxmox-agent`, then:

```bash
cd ~/proxmox-agent
sudo bash install-proxmox-service.sh     # systemd unit: desktopark-proxmox-agent
```

Example `agent.env` (plain `KEY=value` lines, no `export`; the installer sets it to mode 600):

```bash
AGENT_API_KEY=<random secret>
PROXMOX_API_URL=https://pve01.example.com:8006
PROXMOX_NODE=pve01
PROXMOX_TOKEN_ID=desktopark@pve!agent
PROXMOX_TOKEN_SECRET=<token secret>
PROXMOX_TLS_FINGERPRINT=<SHA-256 fingerprint>   # or PROXMOX_CA_CERT / PROXMOX_TLS_INSECURE (exactly one)

AGENT_WORKER_ENABLED=true
AGENT_WEB_URL=https://desktopark.example.com
AGENT_INTERNAL_SECRET=<from the key>
AGENT_WORKSPACE=<from the key>
AGENT_DB_IDENTIFIER=<from the key>
AGENT_CLUSTER_ID=<from the key>

# In-guest domain join (optional)
AGENT_JOIN_DOMAIN=corp.example.com
AGENT_JOIN_OU=OU=Desktops,DC=corp,DC=example,DC=com
AGENT_DOMAIN_JOIN_USER=CORP\svc-join
AGENT_DOMAIN_JOIN_PASS=<password>
```

Keep the domain-join account separate from the Proxmox token: one controls the hypervisor, the other only joins machines to the domain.

### Morpheus / HPE VM Essentials (`morpheus-agent/`)

> **Preview.** The agent creates, powers and deletes desktops, but it hasn't been tested against a live appliance yet, and it doesn't rename or domain-join desktops. Try it on a test group first, and please [open an issue](https://github.com/desktop-ark/desktopark/issues) with what you find.

Download `desktopark-morpheus-agent-<version>-linux-amd64.tgz` from the [latest release](https://github.com/desktop-ark/desktopark/releases/latest), or build it from `morpheus-agent/` with Go 1.25+. Run it on any Linux machine that can reach both the Morpheus appliance and the control plane.

**1. Morpheus account.** Create a dedicated user whose role can, for the group and cloud your desktops go in:

- provision instances (Provisioning → Instances) and delete them, including their volumes
- control instance power (start and stop). This is a separate permission; without it power actions fail with HTTP 403
- read instances, virtual images, service plans, networks and datastores
- optional: read hypervisor hosts and datastores, for host health on the dashboard

**2. Env file** (mode 600). Choose the workspace's provider as **HPE VM Essentials / Morpheus** on the setup page, mint an **agent** key (see above), and combine its env block with the Morpheus settings:

```bash
# Morpheus appliance
VME_API_URL=https://vme.example.com
VME_USERNAME=desktopark-agent
VME_PASSWORD=...
VME_TLS_FINGERPRINT=...   # or VME_CA_CERT=/path/ca.pem; VME_TLS_INSECURE=true for a lab only

# Control plane (from the agent key)
AGENT_WEB_URL=https://desktops.example.com
AGENT_WORKSPACE=...
AGENT_DB_IDENTIFIER=...
AGENT_CLUSTER_ID=...
AGENT_INTERNAL_SECRET=dak_...

# Optional
# AGENT_WORKER_INTERVAL_SECS=30
# AGENT_SB_CONN=...        # Azure Service Bus wake-ups (same as the other agents)
```

**3. Find the IDs** a pool needs:

```bash
morpheus-agent --env-file ./agent.env --discover
```

It lists clouds (zones), groups (sites), layouts, plans, images, networks and datastores, read-only.

**4. Run the worker:** `morpheus-agent --env-file ./agent.env`, as a systemd service in production. With no flag it checks in, picks up jobs, and reports inventory.

**5. Create a pool** under **Desktops → New pool** and fill in the Morpheus IDs from step 3. Use a **sysprepped (generalized) Windows image**: the agent doesn't rename desktops, and clones of an image that isn't generalized share a hostname and SID. New desktops boot as soon as Morpheus creates them.

### Azure Virtual Desktop (`azure-avd/`)

The Bicep templates deploy an AVD landing zone (`landing-zone.bicep`), session hosts (`session-hosts.bicep`), and an Azure Lighthouse delegation for managing a customer subscription (`lighthouse-delegation.bicep`). Connect a workspace to Azure in **service-principal** mode (an app registration scoped to the AVD resource group). **Lighthouse mode is disabled** in the control plane (`LIGHTHOUSE_MODE_ENABLED` in `web/lib/providers/azure/azure-auth.ts`) until it can verify that a workspace owns the subscription it names. This path is early: see [Known limitations](#known-limitations).

## Step 6: Golden images and pools

Every desktop in a pool is cloned from one golden image.

**Hyper-V golden image:**

- A Generation 2 `.vhdx` on a local or Cluster Shared Volume path (not UNC). It must be on a CSV for clusters.
- No sysprep needed. Each clone is a differencing disk, renamed and (optionally) domain-joined offline before first boot.

**Proxmox golden image:**

- A **template** VM, because clones are linked clones.
- The **QEMU guest agent** must be installed in Windows and enabled in the VM options.
- The template's disk should be on **shared storage** (for example NFS with qcow2) so clones can be placed on any node.
- Domain join happens inside the guest, so the template's network must reach your domain controllers and DNS.

**Then, in the console:**

1. Register the image under **Desktops → Golden images**.
2. Create a pool. Choose size, warm spares, the cluster, and who's entitled to it.
3. Set **Edit pool → Session routing**: `Direct only` for a LAN-only install with no relay, `Auto` (the default) when you have a relay. See [Choose your setup](#choose-your-setup).

The agent clones desktops to the pool's target on its next check-in, or immediately if you've configured Service Bus.

## Step 7: Clients

Download the clients from the [latest release](https://github.com/desktop-ark/desktopark/releases/latest), or build them yourself (below).

| Client | Download | Point it at your instance |
|---|---|---|
| Windows | `desktopark-windows-<version>-x64-setup.exe`, or the `.msi` for managed rollouts. Signed by RDD Software Inc. On a network without internet access, use the `-offline` versions, which carry the WebView2 runtime (~300 MB instead of ~15 MB). | On first launch, type your server's address (for example `desktopark.example.com`). The app remembers it. |
| Linux (x86_64, glibc 2.36+) | `desktopark-linux-<version>-x86_64.tgz`. Unpack it and run `./desktopark`. | `~/.config/desktopark/conn.env` with `MINT_URL` (your control plane), `WORKSPACE_ID` and `DESKTOPARK_DEVICE_TOKEN`; add `RELAY_URL` only if you have a relay. `README.txt` in the bundle walks through it. |
| IGEL OS 12 | Not published: an IGEL app has to be signed with your own IGEL certificate. Build it yourself (below). | Same `conn.env` as Linux, pushed via UMS |

What each client does:

- **Windows** signs users in, lists the pools they're entitled to, leases a desktop and connects. It follows each pool's session routing, so the standard build works with or without a relay. (`VITE_LAN_ONLY=1` builds a stripped-down variant with no pools that only connects to a host the user types.)
- **Linux / IGEL** works the same way on a shared device: the user types their Windows username, sees the pools they're entitled to under **My desktops**, and gets a free desktop. The device authenticates with its device token, so each user also proves themselves with an authenticator code (TOTP); the first time, the launcher shows a QR code to enroll one. Routing follows each pool's session routing, exactly like Windows. Typing a host by hand (Direct / Relay) is hidden by default; set `DESKTOPARK_SHOW_MANUAL_MODES=1` to show it, and `DESKTOPARK_DIRECT_ONLY=1` to lock manual connections to Direct.

### Building the clients yourself

| Client | Build |
|---|---|
| Windows (`desktop-windows/`) | `desktop-linuxuild-windows.ps1 -Stage` builds the RDP engine (needs Visual Studio 2022 or its Build Tools with C++), then `npm ci && npx tauri build` in `desktop-windows/`. Set `VITE_API_URL` at build time only if you want the server address pre-filled. |
| Linux (`desktop-linux/`) | `./igel/build-in-docker.sh` builds the same portable bundle the release ships (in Debian bookworm). For a dev build on your own machine: `./build.sh`, then `cargo build --release --bins`. |
| IGEL OS 12 (`desktop-linux/igel/`) | `./igel/build-in-docker.sh`, then `./igel/make-recipe.sh`. Needs IGEL's `igelpkg` SDK and an IGEL signing certificate; see `desktop-linux/igel/README.md`. |

Notes:

- **Windows engine:** the client launches FreeRDP's `sdl-freerdp.exe`, built from `FreeRDP/` with the SDL3 client enabled. Its dependencies (LGPL-only FFmpeg, OpenSSL, zlib, uriparser) are pinned by `desktop-linux/windows-deps/vcpkg.json`, and it must be built with `-DWITH_OPENH264_LOADING=ON`. `desktop-linux/build-windows.ps1 -Stage` builds it and places it with its DLLs in `desktop-windows/src-tauri/bin/`; `desktop-linux/WINDOWS.md` explains each step.
- **Windows code signing** is optional for your own builds: set the `DESKTOPARK_SIGN_*` variables described in `desktop-windows/sign-file.ps1`. Release builds are signed in CI (`.github/workflows/clients.yml`).
- **Linux and IGEL** clients sign in with a **device token**. Mint one under **Settings → Connection → Device tokens**. Device tokens never expire, so revoke them when a device is retired.
- **IGEL packaging** needs IGEL's `igelpkg` SDK (from the IGEL App Creator Portal) and an IGEL signing certificate issued to you; neither is in this repo, and we don't publish IGEL packages signed with ours. If you need help getting your own certificate, email service@desktop-ark.com and we'll point you in the right direction. See `desktop-linux/igel/README.md`.
- **Codecs:** the Windows and Linux clients download Cisco's OpenH264 (v2.5.0, HTTPS, pinned SHA-256) on first use, so devices need outbound HTTPS to `ciscobinary.openh264.org`. Cisco's license requires that it's never bundled and that users can turn it off; the setting is in each client's session options, and Linux admins can force it off with `DESKTOPARK_OPENH264=0`. Without it, sessions still work; only camera H.264 is lost. The Android build has no H.264.

## Optional services

| Service | What it adds | Without it |
|---|---|---|
| Azure Service Bus (`SERVICE_BUS_CONNECTION_STRING`) | Agents pick up jobs immediately | Agents pick up jobs on their next poll |

## Upgrading

1. Read the [release notes](https://github.com/desktop-ark/desktopark/releases) for every version you're skipping over.
2. Back up both databases.
3. Run each version's SQL below, in order, against **both** databases (the same way you ran `def.sql`). Every statement is safe to run twice.
4. Then update the control plane image, the relay, the agents and the clients.

| Version | SQL |
|---|---|
| v0.2.0 | `ALTER TABLE vdi_pools ADD COLUMN IF NOT EXISTS morpheus_config JSONB NULL;`<br>`ALTER TABLE provider_connections DROP CONSTRAINT IF EXISTS valid_provider_type;`<br>`ALTER TABLE provider_connections ADD CONSTRAINT valid_provider_type CHECK (provider_type IN ('hyperv', 'proxmox', 'morpheus', 'aws-workspaces', 'azure-avd'));` |

A fresh install needs none of this: `def.sql` already has the current schema.

## Security checklist

- [ ] HTTPS everywhere: control plane, relay (a real certificate), and agent APIs if they're not on loopback.
- [ ] Local username/password sign-in is **off** on any instance reachable from the internet.
- [ ] MFA is required for the workspace (**Settings → Security**).
- [ ] `ALLOWED_ENTRA_TENANT_IDS` lists only your tenants, and `ALLOWED_EMAIL_DOMAINS` only your domains.
- [ ] `VDI_INTERNAL_ALLOWED_IPS` lists only your agents' and relays' egress IPs.
- [ ] Agents and relays use per-workspace machine keys, and `VDI_INTERNAL_SECRET` is unset (agents can't use it at all; only `legacy-hs256` relays reporting sessions still need it).
- [ ] Relays use `eddsa` mode unless you need in-browser sessions.
- [ ] `TUNNEL_HOST_ALLOWLIST_CIDRS` on the relay is narrowed to your desktop subnets.
- [ ] The reverse proxy overwrites `X-Forwarded-For`.
- [ ] Database access is limited to the app. Hypervisor connection settings in the database aren't encrypted yet (see below).
- [ ] Unused device tokens, machine keys and local accounts are revoked or disabled.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| App won't start: "No sign-in method configured" | Set the Entra variables and/or `AUTH_LOCAL_LOGIN_ENABLED=true`. |
| App won't start: "half-configured" | Set all three `AUTH_MICROSOFT_*` variables, or none of them. |
| App won't start: "requires ALLOWED_ENTRA_TENANT_IDS" | Set it to your Entra tenant GUID. |
| Sign-in succeeds, then lands back on the login page | The site is served over plain HTTP, or `AUTH_URL` doesn't match the public URL. |
| Local sign-in always fails | Check `failure_stage` in `auth_attempts`: `locked` means too many failed attempts (wait 15 minutes or tune `web/lib/local-login-limits.ts`); `unknown` usually means the database is unreachable. |
| Linux/IGEL: "This device isn't set up for pools" | Its `conn.env` lacks `DESKTOPARK_DEVICE_TOKEN` or `WORKSPACE_ID` (the message says which), or has no `MINT_URL`. The launcher log (`/tmp/desktopark-launcher.log`) shows which config file it read. |
| Windows client: "isn't reachable directly and no relay is configured" | The pool routes `Auto` but the client couldn't verify the desktop on the LAN, and there's no relay to fall back to. Check that the client reaches the desktop on 3389, or set the pool to `Direct only`. |
| Entra users get "AccessDenied" | Their tenant isn't in `ALLOWED_ENTRA_TENANT_IDS`, or their email domain isn't in `ALLOWED_EMAIL_DOMAINS`. `failure_stage` in `auth_attempts` says which (`tenant` or `domain`). |
| Agent check-ins return 403 | The agent's cluster ID doesn't match its machine key, or its IP isn't in `VDI_INTERNAL_ALLOWED_IPS` (unset blocks everyone). |
| Agent check-ins return 401 | The agent isn't using a per-workspace machine key. The global `VDI_INTERNAL_SECRET` is refused on agent routes. |
| Relay won't start | Both key modes are set (pick one), or an obsolete `TUNNEL_HOST_ALLOWLIST_REGEX` is still in `relay.env`. |
| RDP authentication fails through the relay but works on the LAN | Use `DOMAIN\username` (or `.\username` for local accounts) instead of a bare username. |
| Proxmox agent sees no VMs or nodes | Token privilege separation: grant the role to the user as well as the token. |

## Known limitations

- **Hypervisor credentials at rest:** provider connection settings, including any Azure service-principal secret, are stored as plain JSON in the database. Restrict database access accordingly.
- **Morpheus / HPE VM Essentials:** preview. Desktops can be created, powered and deleted, but this hasn't been tested on a live appliance yet, and desktops aren't renamed or domain-joined (use a sysprepped image).
- **Azure Virtual Desktop:** early. The Bicep templates are deployed by hand. Some resources they create (role assignments, VNets) may need more rights than the default Lighthouse roles grant.
- **In-browser sessions** need `legacy-hs256` relays.