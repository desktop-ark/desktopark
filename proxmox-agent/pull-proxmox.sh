#!/usr/bin/env bash
# ============================================================================
# pull-proxmox.sh - fetch the proxmox-agent binary + scripts from Azure Blob (read SAS).
#
#   blob (proxmox-agent/*) -> ~/proxmox-agent/
#
# DOWNLOAD ONLY - it never touches the running service. After a pull, run
# ./restart-proxmox.sh to switch the service onto the new binary. Also refreshes
# the box-side scripts (this one included) so the box never runs stale tooling.
#
# The counterpart to publish-proxmox.ps1. Runs ON the agent box where there is
# NO ssh/scp inbound: the box reaches Azure Blob outbound over HTTPS and pulls the
# latest binary. Verifies the sha256 (from the blob's x-ms-meta-sha256) BEFORE
# installing, so a truncated/tampered download is never run.
#
# Reuses the SAME shared SAS as the other agents (AGENT_BLOB_SAS_URL) - no separate URL.
# Pass it as arg 1 or via AGENT_BLOB_SAS_URL. Everything is pulled from the blob's
# proxmox-agent/ folder.
#
# Usage (on the box):
#   ./pull-proxmox.sh 'https://<acct>.blob.core.windows.net/<container>?sv=...&sig=...'
#   # or: export AGENT_BLOB_SAS_URL='...'; ./pull-proxmox.sh
# ============================================================================
set -uo pipefail

sas="${1:-${AGENT_BLOB_SAS_URL:-}}"

# Fallback: if it wasn't passed as arg 1 or exported, read it straight out of agent.env
# next to this script. We GREP the value (not `source agent.env`) on purpose: a SAS url
# holds '&' + '=' which a bare source would treat as background/assignment and mangle.
if [ -z "$sas" ]; then
  envf="$(cd "$(dirname "$0")" && pwd)/agent.env"
  if [ -f "$envf" ]; then
    sas="$(sed -n 's/^[[:space:]]*AGENT_BLOB_SAS_URL[[:space:]]*=[[:space:]]*//p' "$envf" | head -n1)"
    sas="${sas%\"}"; sas="${sas#\"}"   # strip optional surrounding double quotes
    sas="${sas%\'}"; sas="${sas#\'}"   # ...or single quotes
  fi
fi

if [ -z "$sas" ]; then
  echo "ERROR: need the container SAS url (arg 1, AGENT_BLOB_SAS_URL, or AGENT_BLOB_SAS_URL=... in ./agent.env)" >&2
  exit 1
fi
case "$sas" in
  *\?*) : ;;
  *) echo "ERROR: SAS url must include a '?<sas>' query string" >&2; exit 1 ;;
esac

base="${sas%%\?*}"; base="${base%/}"
query="?${sas#*\?}"
url="${base}/proxmox-agent/proxmox-agent-linux${query}"

dir="$HOME/proxmox-agent"
dest="$dir/proxmox-agent-linux"
mkdir -p "$dir"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

echo "[1/3] downloading proxmox-agent-linux..."
if ! curl -fsSL -o "$tmp" "$url"; then
  echo "ERROR: download failed (check the SAS read permission/expiry)" >&2
  exit 1
fi

echo "[2/3] verifying sha256..."
want="$(curl -fsSI "$url" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-ms-meta-sha256"{print $2}')"
got="$(sha256sum "$tmp" | awk '{print $1}')"
if [ -z "$want" ]; then
  echo "WARN: blob has no x-ms-meta-sha256 - skipping integrity check (sha256=$got)"
elif [ "$want" != "$got" ]; then
  echo "ERROR: sha256 mismatch - REFUSING to install (want=$want got=$got)" >&2
  exit 1
else
  echo "    sha256 ok ($got)"
fi

echo "[3/3] installing binary + refreshing scripts..."
mv "$tmp" "$dest"
trap - EXIT
chmod +x "$dest"

# Refresh the box-side scripts too, so a publish updates the whole toolchain.
# mv-over-self is safe: the running bash keeps reading its already-open old fd.
for s in pull-proxmox.sh install-proxmox-service.sh restart-proxmox.sh; do
  st="$(mktemp)"
  if curl -fsSL -o "$st" "${base}/proxmox-agent/${s}${query}"; then
    mv "$st" "$dir/$s"
    chmod +x "$dir/$s"
    echo "    refreshed $s"
  else
    rm -f "$st"
    echo "WARN: could not refresh $s (not published to blob yet?)"
  fi
done

# Download only - deliberately NO restart here. Point at the next step instead.
if systemctl cat desktopark-proxmox-agent >/dev/null 2>&1; then
  echo "downloaded. next step:  ./restart-proxmox.sh"
else
  echo "downloaded. no systemd service on this box yet - one-time setup:"
  echo "  sudo bash install-proxmox-service.sh"
fi
