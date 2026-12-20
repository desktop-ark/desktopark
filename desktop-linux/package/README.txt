DesktopArk Linux client (x86_64)
================================

Requirements: a 64-bit Linux desktop with glibc 2.36 or newer (Debian 12,
Ubuntu 24.04, Fedora 37 or newer), PulseAudio or PipeWire for sound, and curl
plus bzip2 for the one-time OpenH264 download.

1. Mint a device token in your DesktopArk web app:
   Settings -> Connection -> Device tokens.
2. Copy conn.env.example to ~/.config/desktopark/conn.env and fill in your
   server URLs and the device token. Keep that file private (chmod 600).
3. Run ./desktopark

What's inside
  desktopark            starter script (sets up the library path, fetches OpenH264)
  bin/launcher          the DesktopArk launcher
  bin/sdl-freerdp       the RDP engine (FreeRDP's SDL3 client, built from this repo)
  bin/conn              the connector (relay tunnel + RDP session)
  lib/                  bundled libraries (SDL3, FreeRDP, LGPL-only FFmpeg)

OpenH264: Cisco's binary is downloaded by your machine from Cisco on first run
and never bundled. Set DESKTOPARK_OPENH264=0 to turn it off.

Licenses: LICENSE (AGPL-3.0-only), NOTICE, THIRD-PARTY-LICENSES.txt, licenses/.
Source for this build: see the release it came from on
https://github.com/desktop-ark/desktopark/releases
