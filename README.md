# DesktopArk

Open-source VDI: pooled and personal Windows desktops on hypervisors you already own, managed from one control plane. Users connect with native clients, directly on the LAN or through an optional secure relay from anywhere else, so remote access needs no VPN and no RDP port open to the internet. An on-prem install needs no cloud services at all.

## Supported platforms

**Hypervisors**

| Platform | Status |
|---|---|
| Microsoft Hyper-V | ✅ Full: clones, power, delete, inventory; multiple clusters |
| Proxmox VE | ✅ Full: linked clones from a template |
| HPE VM Essentials / Morpheus | ✅ Full: create, power and delete desktops |
| Azure Virtual Desktop | 🧪 Early: Bicep templates deployed by hand |

**Clients**

| Client | Status |
|---|---|
| Windows 10 / 11 (x64) | ✅ Signed `.exe` and `.msi` installers |
| Linux x86_64 (glibc 2.36+, e.g. Debian 12, Ubuntu 24.04) | ✅ Self-contained `.tgz` bundle |
| IGEL OS 12 (12.5.0+) | ✅ Build it and sign it with your own IGEL certificate |
| Web browser | Optional: in-browser sessions through the relay |
| Android / Chromebook | 🚧 In progress, not released yet |

## Components

| Path | What it is | Needed? | Stack |
|---|---|---|---|
| `web/` | Control plane: user portal, broker, pools, entitlement, job queue, admin APIs | Always | Next.js, Postgres |
| `dmz-relay/` | Relay that carries sessions for users outside your network, using short-lived signed tokens | Remote users only | Go |
| `hyperv-remote-agent/` | Hyper-V executor (clones, power, delete, inventory), multi-cluster | One agent per hypervisor you use | Go |
| `proxmox-agent/` | Proxmox VE executor (linked clones) | One agent per hypervisor you use | Go |
| `morpheus-agent/` | HPE VM Essentials / Morpheus executor (create, power, delete) | One agent per hypervisor you use | Go |
| `azure-avd/` | Azure Virtual Desktop templates (landing zone, Lighthouse delegation, session hosts) | Azure Virtual Desktop only | Bicep |
| `desktop-windows/` | Windows client (also builds for Android / Chromebook) | Windows users | Tauri, FreeRDP |
| `desktop-linux/` | Linux and IGEL OS thin client | Linux / IGEL users | Rust, FreeRDP |
| `rdp-bridge/` | In-browser RDP (WASM decode) | In-browser sessions only | C, Node |
| `FreeRDP/` | FreeRDP fork used by the clients | Built into the clients | C |
| `guacamole-server/` | guacd, used for browser sessions | In-browser sessions only | C |

## How it fits together

- Agents run next to each hypervisor and only make outbound calls to the control plane, which hands them provisioning jobs.
- When a user opens a desktop, the control plane leases one from a pool.
- On the LAN, the client connects to the desktop directly. From outside, it gets a short-lived token and the relay carries the RDP session to the desktop.

## Deploying

See **[docs/self-hosting.md](docs/self-hosting.md)** for the full walkthrough. It starts with "Choose your setup": an on-prem, LAN-only install skips the relay and uses plain username/password sign-in. `web/.env.example` lists every control-plane setting.

⚠️ Username/password sign-in is meant for on-prem instances on a private network. Never expose an instance with it enabled to the public internet; use Microsoft Entra ID there.

## Download

Every release is built by CI from a tagged commit and published on [GitHub Releases](https://github.com/desktop-ark/desktopark/releases):

- **Agents and relay:** Hyper-V (Windows, signed by RDD Software Inc.), Proxmox, Morpheus and the DMZ relay bundle, with `SHA256SUMS`.
- **Container images** on ghcr.io: `desktopark-web` (control plane), `desktopark-relay`, `desktopark-guacd` and `desktopark-rdp-bridge` (in-browser sessions).
- **Desktop clients:** a signed Windows installer (`.exe` and `.msi`, plus `-offline` versions that include WebView2 for networks without internet access) and a Linux x86_64 bundle. IGEL packages aren't published, because each IGEL app has to be signed with the vendor's own IGEL certificate. Build that one yourself ([docs/self-hosting.md](docs/self-hosting.md), Step 7).

## Building from source

The repository itself contains **no compiled binaries** — no installers, agent executables, DLLs or WASM. (The one exception is the standard Gradle wrapper jar that bootstraps the Android build.) Everything is built from the source here, so what you run can always be checked against the code, and the AGPL's "corresponding source" is simply this repo. Build steps for every component are in [docs/self-hosting.md](docs/self-hosting.md); the Windows RDP engine (`sdl-freerdp.exe`) is covered in [desktop-linux/WINDOWS.md](desktop-linux/WINDOWS.md). Build outputs are git-ignored so they can't be committed by accident.

## License

Copyright (C) 2026 RDD Software Inc.

DesktopArk's own code is licensed under the [GNU AGPL-3.0-only](LICENSE). Third-party code in this repository keeps its original license: `FreeRDP/`, `guacamole-server/` and the FreeRDP-derived files in `rdp-bridge/` are Apache-2.0 (our changes to them too), and the bundled fonts are under the SIL Open Font License or the Ubuntu Font Licence. [NOTICE](NOTICE) lists every third-party component and every file we modified.

The DesktopArk name and logo are trademarks of RDD Software Inc. and aren't covered by the AGPL; see [TRADEMARKS.md](TRADEMARKS.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Contributors sign the [CLA](CLA.md) once, before their first pull request is merged.

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md). Security issues: see [SECURITY.md](SECURITY.md).

## Contact

service@desktop-ark.com
