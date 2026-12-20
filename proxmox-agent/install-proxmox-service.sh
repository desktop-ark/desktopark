#!/usr/bin/env bash
# ============================================================================
# install-proxmox-service.sh - one-time: run the proxmox-agent as a systemd service.
#
#   unit (desktopark-proxmox-agent.service) -> enable --now -> survives logout/reboot.
#
# The counterpart to pull-proxmox.sh (download only) and restart-proxmox.sh
# (restart only). Run this ONCE per box; after that every update is:
#   ./pull-proxmox.sh && ./restart-proxmox.sh
# Re-running is safe: it rewrites the unit and restarts.
#
# Expects the usual layout NEXT TO this script (i.e. ~/proxmox-agent/):
#   proxmox-agent-linux   the binary (pull-proxmox.sh puts it here)
#   agent.env             the same config/secrets file you source manually today
#
# The service loads agent.env via systemd EnvironmentFile: plain KEY=value lines,
# surrounding quotes are stripped, NO shell expansion - the existing quoted values
# work as-is, but `export KEY=...` lines do NOT (we refuse loudly below).
# It runs as the NON-ROOT user who invoked sudo, never as root.
#
# Usage (on the box, from ~/proxmox-agent):
#   sudo bash install-proxmox-service.sh
#   journalctl -u desktopark-proxmox-agent -f      # watch it live
# ============================================================================
set -euo pipefail

log() { printf '[proxmox-agent] %s\n' "$*"; }
die() { printf '[proxmox-agent] ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "must run as root (sudo bash install-proxmox-service.sh)."

SVC=desktopark-proxmox-agent
UNIT=/etc/systemd/system/$SVC.service

AGENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
BIN="$AGENT_DIR/proxmox-agent-linux"
ENV_FILE="$AGENT_DIR/agent.env"

# The agent only talks OUTBOUND (Proxmox API + Service Bus); nothing needs root.
RUN_USER="${SUDO_USER:-}"
if [ -z "$RUN_USER" ] || [ "$RUN_USER" = "root" ]; then
  die "run via sudo from the normal login user (so the service runs unprivileged), not a direct root shell."
fi

[ -f "$BIN" ]      || die "missing $BIN - run pull-proxmox.sh first."
[ -f "$ENV_FILE" ] || die "missing $ENV_FILE - create it (the same file you source manually)."
chmod +x "$BIN"

# systemd EnvironmentFile does not understand `export`; a line like
# `export PROXMOX_TOKEN=...` would be silently skipped and the agent would start
# half-configured. Refuse loudly instead.
if grep -qE '^[[:space:]]*export[[:space:]]' "$ENV_FILE"; then
  die "agent.env contains 'export' lines - systemd EnvironmentFile needs plain KEY=value; drop the 'export ' prefixes."
fi

# agent.env holds the Proxmox API token + Service Bus creds - lock it down.
chown "$RUN_USER" "$ENV_FILE"
chmod 600 "$ENV_FILE"

cat > "$UNIT" <<EOF
[Unit]
Description=Desktopark Proxmox Agent
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$AGENT_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$BIN
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
chmod 644 "$UNIT"

systemctl daemon-reload
systemctl enable "$SVC" >/dev/null 2>&1 || true
systemctl restart "$SVC"
sleep 1
if ! systemctl is-active --quiet "$SVC"; then
  journalctl -u "$SVC" -n 30 --no-pager || true
  die "service failed to start (log above) - usually a bad/missing value in agent.env."
fi

log "service is running (survives logout, starts on boot, auto-restarts on crash)."
log "watch it live:   journalctl -u $SVC -f"
log "update flow:     ./pull-proxmox.sh && ./restart-proxmox.sh"
