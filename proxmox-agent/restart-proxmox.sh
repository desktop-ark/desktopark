#!/usr/bin/env bash
# ============================================================================
# restart-proxmox.sh - restart the proxmox-agent service onto the NEW binary.
#
# The counterpart to pull-proxmox.sh, which ONLY downloads: after a pull, run
# this so the freshly downloaded binary is the one actually running.
#
# Usage (on the box, from ~/proxmox-agent):
#   ./restart-proxmox.sh
# ============================================================================
set -euo pipefail

SVC=desktopark-proxmox-agent

if ! systemctl cat "$SVC" >/dev/null 2>&1; then
  echo "ERROR: no $SVC service on this box yet - one-time setup first:" >&2
  echo "  sudo bash install-proxmox-service.sh" >&2
  exit 1
fi

echo "restarting $SVC..."
sudo systemctl restart "$SVC"
sleep 1
if systemctl is-active --quiet "$SVC"; then
  # Surface the startup line (it carries the build stamp) so a redeploy that
  # didn't take is obvious right here.
  journalctl -u "$SVC" -n 20 --no-pager 2>/dev/null | grep -F 'starting proxmox-agent' | tail -n1 || true
  echo "service restarted. watch it live:  journalctl -u $SVC -f"
else
  echo "ERROR: $SVC failed to start - see: journalctl -u $SVC -n 30" >&2
  exit 1
fi
