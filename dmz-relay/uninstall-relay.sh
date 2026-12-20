#!/usr/bin/env bash
# ============================================================================
# uninstall-relay.sh - remove everything install-relay.sh put on this box.
#
# Reverses the DMZ relay install: stops/removes the service, binary, secrets,
# cert, service user, deploy folder, and our nginx site. Idempotent. Run as root.
#
#   sudo bash uninstall-relay.sh                     # remove relay (keep nginx pkg)
#   sudo PURGE_NGINX=1 bash uninstall-relay.sh       # also purge the nginx package
#   sudo REVERT_UFW=1  bash uninstall-relay.sh       # also drop the 443/80 ufw allows
# ============================================================================
set -uo pipefail
log() { printf '[uninstall-relay] %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "must run as root (sudo)"; exit 1; }

log "stopping + removing relay service ..."
systemctl disable --now desktopark-relay 2>/dev/null || true
rm -f /etc/systemd/system/desktopark-relay.service
systemctl daemon-reload 2>/dev/null || true

log "removing files (binary, secrets, cert, deploy folder) ..."
rm -rf /opt/desktopark-relay /etc/desktopark-relay /etc/ssl/desktopark /opt/desktopark-deploy

log "removing service user ..."
userdel desktopark-relay 2>/dev/null || true

log "removing our nginx site + TLS snippet ..."
rm -f /etc/nginx/sites-enabled/desktopark-dmz /etc/nginx/sites-available/desktopark-dmz
rm -f /etc/nginx/snippets/desktopark-tls.conf

# fail2ban: remove only OUR jail + filter; the package (and any other jails)
# stay - uninstalling the relay is no reason to unguard the rest of the box.
if [ -e /etc/fail2ban/jail.d/desktopark-relay.local ] || [ -e /etc/fail2ban/filter.d/desktopark-relay.conf ]; then
  log "removing our fail2ban jail + filter ..."
  rm -f /etc/fail2ban/jail.d/desktopark-relay.local /etc/fail2ban/filter.d/desktopark-relay.conf
  systemctl reload fail2ban 2>/dev/null || systemctl restart fail2ban 2>/dev/null || true
fi
# Let's Encrypt certs are deliberately KEPT: re-issuing burns rate limit (5 certs
# per domain per week) and a reinstall on the same box should just pick them up.
# Remove them by hand if you really mean it:  certbot delete --cert-name <domain>
if command -v nginx >/dev/null 2>&1; then
  if [ "${PURGE_NGINX:-0}" = "1" ]; then
    log "purging nginx package ..."
    systemctl disable --now nginx 2>/dev/null || true
    apt-get purge -y nginx nginx-common nginx-core 2>/dev/null || true
    apt-get autoremove -y 2>/dev/null || true
  else
    nginx -t >/dev/null 2>&1 && systemctl reload nginx 2>/dev/null || true
  fi
fi

if [ "${REVERT_UFW:-0}" = "1" ] && command -v ufw >/dev/null 2>&1; then
  log "reverting ufw 443/80 allows ..."
  ufw delete allow 443/tcp 2>/dev/null || true
  ufw delete allow 80/tcp  2>/dev/null || true
fi

log "----- verify -----"
systemctl status desktopark-relay >/dev/null 2>&1 && log "WARN: service still present" || log "service: gone"
for p in /opt/desktopark-relay /etc/desktopark-relay /etc/ssl/desktopark /opt/desktopark-deploy; do
  [ -e "$p" ] && log "WARN: still exists: $p" || true
done
id desktopark-relay >/dev/null 2>&1 && log "WARN: user still exists" || log "user: gone"
log "done."
