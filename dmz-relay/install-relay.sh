#!/usr/bin/env bash
# ============================================================================
# install-relay.sh - pull the DMZ relay from Azure Blob and restart it.
#
#   download -> verify -> swap binary -> restart.   No options.
#
# Everything else (service user, secrets, TLS cert, nginx site) is only touched
# when it is missing or has actually changed, so the routine update really is
# just the binary. Run as root on the DMZ box; safe to re-run any time.
#
#   cd /opt/desktopark-deploy && sudo bash install-relay.sh
#
# Config lives in a ".env" NEXT TO this script (env vars win over the file):
# Bundle source - set EXACTLY ONE:
#   RELAY_BUNDLE         path to a local bundle built from source:
#                          GOOS=linux GOARCH=amd64 go build -o relay .
#                          tar -czf dmz-relay.tgz relay nginx.conf desktopark-relay.service
#   RELAY_BUNDLE_SHA256  (optional) expected sha256 of RELAY_BUNDLE
#   RELAY_BLOB_SAS_URL   container READ SAS, including the "?<sas>" query
#                        (the publish-relay.ps1 Azure Blob flow)
#   ...plus EXACTLY ONE key-mode set (both present = refused, ambiguous):
#   eddsa (relays on boxes you do not fully control - holds NOTHING that can mint tokens):
#     TUNNEL_VERIFY_PUBKEY standard base64 of the RAW 32-byte Ed25519 public key
#     RELAY_ID             this relay's UUID from the web app (tokens' aud)
#     RELAY_MACHINE_KEY    (optional) per-relay session-callback key; needs
#     WEB_BASE_URL         ...this, and vice versa (set both or neither)
#   legacy (relays you run next to the control plane - shared secrets that CAN mint tokens):
#     TUNNEL_HMAC_SECRET   >=32 chars; MUST match what the web app mints with
#     TUNNEL_ENC_KEY       base64 of exactly 32 bytes; MUST match the web mint
#   RELAY_TLS_MODE       letsencrypt | provided | selfsigned   (see below)
#   RELAY_DOMAIN         the public hostname (required for letsencrypt)
#   RELAY_LE_EMAIL       expiry-notice address (required for letsencrypt)
#   RELAY_TLS_CERT/_KEY  full-chain + key paths (required for provided)
#   RELAY_VERSION        (optional) pin/rollback to a published build sha
#   RELAY_CERT_CN        self-signed cert CN/SAN (required for selfsigned; falls
#                        back to RELAY_DOMAIN only when that is set)
#
# TLS MODES:
#   selfsigned   DEFAULT while no real cert exists. Browsers warn once; both
#                native clients connect fine (they set danger_accept_invalid_certs).
#                /guac + /bridge sessions are MITM-able, because for those routes
#                this TLS session is the ONLY layer protecting keystrokes and
#                pixels. HSTS stays off - it would pin browsers into a permanent
#                hard failure with no click-through.
#   letsencrypt  Issues + auto-renews over HTTP-01: needs RELAY_DOMAIN
#                pointing here AND inbound :80 open to the internet (the challenge
#                is plain HTTP - forwarding only :443 is the usual reason issuance
#                fails behind NAT). Enables HSTS.
#   provided     Point RELAY_TLS_CERT/_KEY at your own cert. Enables HSTS.
#
# Unset = selfsigned, and the install prints a loud banner saying so. That is a
# real weakening, so it is never quiet - but it is also the state we are
# deliberately testing in, so it does not block the run.
#
# Secrets are NEVER auto-generated - a random key would reject every real
# token. If they are missing we write a template and stop.
#
# First time on a box - run 1 writes the .env template for you, then stops:
#   sudo mkdir -p /opt/desktopark-deploy && cd /opt/desktopark-deploy
#   SAS='https://<acct>.blob.core.windows.net/<container>?sv=...&sig=...'
#   sudo curl -fsS -o install-relay.sh "${SAS%%\?*}/dmz-relay/install-relay.sh?${SAS#*\?}"
#   sudo RELAY_BLOB_SAS_URL="$SAS" bash install-relay.sh
#   sudo nano .env            # uncomment + fill ONE key-mode block
#   sudo bash install-relay.sh
# ============================================================================
set -euo pipefail

log() { printf '[relay] %s\n' "$*"; }
die() { printf '[relay] ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "must run as root (sudo)."

INSTALL_DIR=/opt/desktopark-relay
SECRET_FILE=/etc/desktopark-relay/relay.env
CERT_DIR=/etc/ssl/desktopark
CRT="$CERT_DIR/dmz-selfsigned.crt"
KEY="$CERT_DIR/dmz-selfsigned.key"
UNIT=/etc/systemd/system/desktopark-relay.service
NGINX_SITE=/etc/nginx/sites-available/desktopark-dmz
TLS_SNIPPET=/etc/nginx/snippets/desktopark-tls.conf
ACME_WEBROOT=/var/www/letsencrypt

# ---- config: a value already in the environment wins over the .env file ----
# Parsed line by line on purpose: the SAS contains '&', so sourcing it would
# background half the URL.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"

# First run on a fresh box: write the config template ourselves and stop, so
# there is no second file to go fetch. RELAY_BLOB_SAS_URL is pre-filled if it
# was passed in the environment (you already had it, to curl this script).
if [ ! -f "$ENV_FILE" ]; then
  ( umask 077; cat > "$ENV_FILE" <<EOF
# DMZ relay deploy config. Fill the REPLACE_ME values, then re-run:
#   sudo bash install-relay.sh

# Bundle source - set EXACTLY ONE of these two:
# Local bundle built from source (see the header of install-relay.sh):
# RELAY_BUNDLE=/opt/desktopark-deploy/dmz-relay.tgz
# Or a container READ SAS used to pull the bundle. Must include the "?" query.
RELAY_BLOB_SAS_URL=${RELAY_BLOB_SAS_URL:-REPLACE_ME_read_sas_url_including_query_OR_use_RELAY_BUNDLE}

# KEY MODE - uncomment and fill EXACTLY ONE of the two blocks below.
#
# eddsa: for any box you do not fully control. The relay only
# holds the PUBLIC key, so a stolen box cannot forge sessions. Raw tunnel only
# (/rdp-tunnel); /guac + /bridge sessions are unavailable in this mode.
# Copy all values from the relay's page in the web app.
# TUNNEL_VERIFY_PUBKEY=REPLACE_ME_base64_of_raw_32_byte_ed25519_pubkey
# RELAY_ID=REPLACE_ME_relay_uuid
# Session open/close reporting (optional - set both or neither):
# WEB_BASE_URL=https://app.example.com
# RELAY_MACHINE_KEY=REPLACE_ME_relay_machine_key
#
# legacy: relays you fully control only. Both MUST be byte-identical to what the web app
# mints tokens with, or every connect fails auth. Copy them from the web config.
# Use a DIFFERENT pair per environment: these keys MINT tokens (the JWE is
# alg=dir), so sharing them means a compromise of one box forges sessions on all.
# TUNNEL_HMAC_SECRET=REPLACE_ME_min_32_chars
# TUNNEL_ENC_KEY=REPLACE_ME_base64_of_32_bytes

# TLS. Unset = selfsigned. Use letsencrypt or provided for production.
# The install prints a banner every run saying what that leaves exposed.
# RELAY_TLS_MODE=selfsigned
#
# RELAY_TLS_MODE=letsencrypt
# RELAY_DOMAIN=relay.example.com     # required for letsencrypt
# RELAY_LE_EMAIL=ops@example.com     # required for letsencrypt (expiry notices)
#   ...also needs inbound :80 open to the internet, not just :443.
# RELAY_TLS_MODE=provided
# RELAY_TLS_CERT=/etc/ssl/desktopark/fullchain.pem
# RELAY_TLS_KEY=/etc/ssl/desktopark/privkey.pem

# Optional:
# RELAY_VERSION=a1b2c3d            # pin/rollback to a published build
# RELAY_CERT_CN=relay.example.com  # self-signed cert CN/SAN (required for selfsigned)
# RELAY_F2B_IGNOREIP=x.x.x.x       # extra IPs fail2ban must NEVER ban (space-
#                                  # separated) - e.g. the office public egress
#                                  # IP if LAN tests reach the relay via hairpin
#                                  # NAT. Private ranges are always exempt.
EOF
  )
  chmod 600 "$ENV_FILE"
  # We run under sudo, so this file would land root-owned and you would need
  # sudo just to edit it. Hand it to whoever invoked us.
  if [ -n "${SUDO_USER:-}" ]; then chown "$SUDO_USER" "$ENV_FILE" 2>/dev/null || true; fi
  die "first run: wrote $ENV_FILE - fill the REPLACE_ME values, then re-run this script."
fi

if [ -f "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|\#*) continue ;; esac
    key="${line%%=*}"; val="${line#*=}"
    key="${key// /}"; val="${val%$'\r'}"
    val="${val%\"}"; val="${val#\"}"; val="${val%\'}"; val="${val#\'}"
    [ -n "$key" ] || continue
    if [ -z "${!key:-}" ]; then export "$key=$val"; fi
  done < "$ENV_FILE"
fi

BUNDLE_PATH="${RELAY_BUNDLE:-}"
SAS_URL="${RELAY_BLOB_SAS_URL:-}"
case "$SAS_URL" in REPLACE_ME*) SAS_URL="" ;; esac
if [ -n "$BUNDLE_PATH" ] && [ -n "$SAS_URL" ]; then
  die "set EXACTLY ONE of RELAY_BUNDLE or RELAY_BLOB_SAS_URL (both are set)."
fi
if [ -z "$BUNDLE_PATH" ] && [ -z "$SAS_URL" ]; then
  die "set RELAY_BUNDLE (local bundle) or RELAY_BLOB_SAS_URL (put it in $ENV_FILE)."
fi
if [ -n "$SAS_URL" ]; then
  case "$SAS_URL" in *\?*) : ;; *) die "RELAY_BLOB_SAS_URL must include a '?<sas>' query string." ;; esac
  BASE_URL="${SAS_URL%%\?*}"; BASE_URL="${BASE_URL%/}"
  SAS_Q="?${SAS_URL#*\?}"
fi
CERT_CN="${RELAY_CERT_CN:-${RELAY_DOMAIN:-}}"

for t in curl tar openssl sha256sum systemctl od; do
  command -v "$t" >/dev/null || die "missing required tool: $t"
done

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
if [ -n "$BUNDLE_PATH" ]; then
  # ---- 1+2 (local). Bundle built from source; optional pinned sha256 ----
  [ -f "$BUNDLE_PATH" ] || die "RELAY_BUNDLE not found: $BUNDLE_PATH"
  cp "$BUNDLE_PATH" "$TMP/bundle.tgz"
  GOT="$(sha256sum "$TMP/bundle.tgz" | awk '{print $1}')"
  if [ -n "${RELAY_BUNDLE_SHA256:-}" ]; then
    [ "$(echo "$RELAY_BUNDLE_SHA256" | tr 'A-F' 'a-f')" = "$GOT" ] \
      || die "sha256 mismatch: expected=$RELAY_BUNDLE_SHA256 local=$GOT"
    log "sha256 verified: $GOT"
  else
    log "local bundle $BUNDLE_PATH (sha256 $GOT, not pinned - set RELAY_BUNDLE_SHA256 to pin)"
  fi
else
  # ---- 1. download (RELAY_VERSION pins an older build for rollback) ----
  if [ -n "${RELAY_VERSION:-}" ]; then BLOB="dmz-relay/dmz-relay-${RELAY_VERSION}.tgz"
  else BLOB="dmz-relay/dmz-relay.tgz"; fi
  log "downloading $BLOB ..."
  curl -fsS -D "$TMP/headers.txt" -o "$TMP/bundle.tgz" "${BASE_URL}/${BLOB}${SAS_Q}" \
    || die "download failed - check SAS read perms/expiry, and that publish-relay.ps1 has run."

  # ---- 2. verify against the blob's own sha256 metadata ----
  WANT="$(grep -i '^x-ms-meta-sha256:' "$TMP/headers.txt" | tr -d '\r' | awk '{print tolower($2)}')"
  GOT="$(sha256sum "$TMP/bundle.tgz" | awk '{print $1}')"
  if [ -n "$WANT" ]; then
    [ "$WANT" = "$GOT" ] || die "sha256 mismatch: blob=$WANT local=$GOT (corrupt or tampered)."
    log "sha256 verified: $GOT"
  else
    log "WARN: blob has no sha256 metadata; skipping integrity check."
  fi
fi

tar -xzf "$TMP/bundle.tgz" -C "$TMP"
for f in relay nginx.conf desktopark-relay.service; do
  [ -f "$TMP/$f" ] || die "bundle is missing $f"
done
[ "$(head -c4 "$TMP/relay" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ] \
  || die "relay is not a Linux ELF binary (wrong artifact?)."

# ---- 3. one-time bootstrap: user, secrets, cert (skipped once they exist) ----
id -u desktopark-relay >/dev/null 2>&1 \
  || useradd --system --no-create-home --shell /usr/sbin/nologin desktopark-relay

install -d -m0700 "$(dirname "$SECRET_FILE")"

# Key mode comes from the config. Each mode's variables are refused alongside
# the other's - a box with both is ambiguous, and an eddsa box that still holds
# the shared HMAC secret would quietly remain able to mint tokens.
case "${TUNNEL_HMAC_SECRET:-}${TUNNEL_ENC_KEY:-}${TUNNEL_VERIFY_PUBKEY:-}${RELAY_ID:-}${RELAY_MACHINE_KEY:-}" in
  *REPLACE_ME*) die "a key-mode value in $ENV_FILE still says REPLACE_ME - fill it in and re-run." ;;
esac
HAS_LEGACY=0; HAS_EDDSA=0
if [ -n "${TUNNEL_HMAC_SECRET:-}" ] || [ -n "${TUNNEL_ENC_KEY:-}" ]; then HAS_LEGACY=1; fi
if [ -n "${TUNNEL_VERIFY_PUBKEY:-}" ] || [ -n "${RELAY_ID:-}" ] || [ -n "${RELAY_MACHINE_KEY:-}" ]; then HAS_EDDSA=1; fi
[ "$HAS_LEGACY$HAS_EDDSA" != "11" ] \
  || die "both key modes configured (TUNNEL_HMAC_SECRET/TUNNEL_ENC_KEY AND TUNNEL_VERIFY_PUBKEY/RELAY_ID/RELAY_MACHINE_KEY) - keep exactly one set in $ENV_FILE."

# rewrite_secret_file <strip-regex> <new lines...>: keeps any hand-added lines
# (e.g. HYPERV_AGENT_*) except the keys matched by strip-regex, then appends
# the new key lines. Written to a temp file and moved, so it is never partial.
rewrite_secret_file() {
  local strip="$1"; shift
  local tmpf="$SECRET_FILE.tmp"
  ( umask 077
    if [ -f "$SECRET_FILE" ]; then grep -Ev "$strip" "$SECRET_FILE" || true; fi
    printf '%s\n' "$@"
  ) > "$tmpf"
  chmod 600 "$tmpf"
  mv -f "$tmpf" "$SECRET_FILE"
}
KEYMODE_VARS='^(TUNNEL_HMAC_SECRET|TUNNEL_ENC_KEY|TUNNEL_VERIFY_PUBKEY|RELAY_ID|RELAY_MACHINE_KEY)='

if [ "$HAS_EDDSA" = "1" ]; then
  [ -n "${TUNNEL_VERIFY_PUBKEY:-}" ] || die "eddsa mode: TUNNEL_VERIFY_PUBKEY is required."
  [ -n "${RELAY_ID:-}" ] || die "eddsa mode: RELAY_ID is required."
  dec="$(printf '%s' "$TUNNEL_VERIFY_PUBKEY" | base64 -d 2>/dev/null | wc -c | tr -d ' ' || true)"
  [ "$dec" = "32" ] || die "TUNNEL_VERIFY_PUBKEY must be standard base64 of the raw 32-byte Ed25519 public key (decoded to $dec)."
  [[ "$RELAY_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] \
    || die "RELAY_ID must be a UUID (8-4-4-4-12 hex)."
  [ -z "${VDI_INTERNAL_SECRET:-}" ] \
    || die "eddsa mode: remove VDI_INTERNAL_SECRET from $ENV_FILE (use the per-relay RELAY_MACHINE_KEY)."
  if [ -n "${RELAY_MACHINE_KEY:-}" ] && [ -z "${WEB_BASE_URL:-}" ]; then
    die "RELAY_MACHINE_KEY is set but WEB_BASE_URL is missing (set both or neither)."
  fi
  if [ -n "${WEB_BASE_URL:-}" ] && [ -z "${RELAY_MACHINE_KEY:-}" ]; then
    die "WEB_BASE_URL is set but RELAY_MACHINE_KEY is missing (set both or neither)."
  fi
  set -- "TUNNEL_VERIFY_PUBKEY=$TUNNEL_VERIFY_PUBKEY" "RELAY_ID=$RELAY_ID"
  if [ -n "${RELAY_MACHINE_KEY:-}" ]; then
    set -- "$@" "WEB_BASE_URL=$WEB_BASE_URL" "RELAY_MACHINE_KEY=$RELAY_MACHINE_KEY"
  fi
  # In sync = every wanted line present verbatim, no legacy key left behind, and
  # no stale callback pair when reporting was switched off. Otherwise rewrite
  # (this is also how a pubkey rotation or a legacy->eddsa switch lands).
  insync=1
  [ -f "$SECRET_FILE" ] || insync=0
  if [ "$insync" = "1" ]; then
    for want in "$@"; do grep -Fxq -- "$want" "$SECRET_FILE" || { insync=0; break; }; done
    if grep -Eq '^(TUNNEL_HMAC_SECRET|TUNNEL_ENC_KEY|VDI_INTERNAL_SECRET)=' "$SECRET_FILE"; then insync=0; fi
    if [ -z "${RELAY_MACHINE_KEY:-}" ] && grep -Eq '^(WEB_BASE_URL|RELAY_MACHINE_KEY)=' "$SECRET_FILE"; then insync=0; fi
  fi
  if [ "$insync" = "0" ]; then
    rewrite_secret_file '^(TUNNEL_HMAC_SECRET|TUNNEL_ENC_KEY|VDI_INTERNAL_SECRET|TUNNEL_VERIFY_PUBKEY|RELAY_ID|RELAY_MACHINE_KEY|WEB_BASE_URL)=' "$@"
    log "wrote $SECRET_FILE (key mode: eddsa, relay $RELAY_ID)."
  fi
  log "key mode: eddsa - this box holds no token-minting secret."
elif ! { [ -f "$SECRET_FILE" ] \
         && grep -Eq '^TUNNEL_HMAC_SECRET=.{32,}$' "$SECRET_FILE" \
         && grep -Eq '^TUNNEL_ENC_KEY=.+$'         "$SECRET_FILE" \
         && ! grep -Eq '^(TUNNEL_VERIFY_PUBKEY|RELAY_ID|RELAY_MACHINE_KEY)=' "$SECRET_FILE" \
         && ! grep -q 'REPLACE_ME' "$SECRET_FILE"; }; then
  # Legacy, and the secrets file is missing/incomplete: (re)write it from config.
  # An already-valid legacy file is left untouched (same as before eddsa existed).
  if [ "$HAS_LEGACY" = "1" ] && [ -n "${TUNNEL_HMAC_SECRET:-}" ] && [ -n "${TUNNEL_ENC_KEY:-}" ]; then
    [ "${#TUNNEL_HMAC_SECRET}" -ge 32 ] || die "TUNNEL_HMAC_SECRET must be >=32 chars."
    dec="$(printf '%s' "$TUNNEL_ENC_KEY" | base64 -d 2>/dev/null | wc -c | tr -d ' ' || true)"
    [ "$dec" = "32" ] || die "TUNNEL_ENC_KEY must be base64 of exactly 32 bytes (decoded to $dec)."
    # Coming back from eddsa: its WEB_BASE_URL was paired with RELAY_MACHINE_KEY,
    # which legacy refuses - drop the pair so the relay doesn't fail the pairing
    # check (legacy reporting needs WEB_BASE_URL + VDI_INTERNAL_SECRET by hand).
    strip="$KEYMODE_VARS"
    if [ -f "$SECRET_FILE" ] && grep -Eq '^RELAY_MACHINE_KEY=' "$SECRET_FILE"; then
      strip='^(TUNNEL_HMAC_SECRET|TUNNEL_ENC_KEY|TUNNEL_VERIFY_PUBKEY|RELAY_ID|RELAY_MACHINE_KEY|WEB_BASE_URL)='
    fi
    rewrite_secret_file "$strip" \
      "TUNNEL_HMAC_SECRET=$TUNNEL_HMAC_SECRET" "TUNNEL_ENC_KEY=$TUNNEL_ENC_KEY"
    log "wrote $SECRET_FILE from config (key mode: legacy)."
  elif [ "$HAS_LEGACY" = "1" ]; then
    die "legacy mode needs BOTH TUNNEL_HMAC_SECRET and TUNNEL_ENC_KEY in $ENV_FILE."
  else
    die "no key mode configured - fill the eddsa (TUNNEL_VERIFY_PUBKEY + RELAY_ID) or legacy (TUNNEL_HMAC_SECRET + TUNNEL_ENC_KEY) block in $ENV_FILE and re-run."
  fi
else
  log "key mode: legacy (existing $SECRET_FILE kept)."
fi

# TLS itself is provisioned in step 5, after nginx exists - Let's Encrypt's
# HTTP-01 challenge is served BY nginx, so the cert cannot come first.

# ---- 4. the actual update: swap the binary + unit, restart ----
install -d -o desktopark-relay -g desktopark-relay "$INSTALL_DIR"
if [ -f "$INSTALL_DIR/relay" ]; then cp -f "$INSTALL_DIR/relay" "$INSTALL_DIR/relay.bak"; fi
install -o desktopark-relay -g desktopark-relay -m0755 "$TMP/relay" "$INSTALL_DIR/relay"
install -m0644 "$TMP/desktopark-relay.service" "$UNIT"
systemctl daemon-reload
systemctl enable desktopark-relay >/dev/null 2>&1 || true
systemctl restart desktopark-relay
sleep 1
if ! systemctl is-active --quiet desktopark-relay; then
  journalctl -u desktopark-relay -n 30 --no-pager || true
  die "relay failed to start (see above) - usually a bad secret or a port in use."
fi
log "relay restarted."

# ---- 5. nginx + TLS ----
if ! command -v nginx >/dev/null; then
  command -v apt-get >/dev/null || die "nginx absent and no apt-get - install nginx manually."
  log "installing nginx ..."
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx >/dev/null
fi

# nginx.conf includes the TLS snippet, so the snippet must exist before any
# `nginx -t`. render_tls_snippet <cert> <key> <hsts:1|0>
render_tls_snippet() {
  install -d -m0755 /etc/nginx/snippets
  {
    printf 'ssl_certificate     %s;\n' "$1"
    printf 'ssl_certificate_key %s;\n' "$2"
    if [ "$3" = "1" ]; then
      printf 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;\n'
    else
      printf '# HSTS deliberately OFF for a self-signed cert: it would pin browsers\n'
      printf '# into a permanent hard failure with no click-through.\n'
    fi
  } > "$TLS_SNIPPET"
  chmod 0644 "$TLS_SNIPPET"
}

make_selfsigned() {
  install -d "$CERT_DIR"
  if [ ! -s "$CRT" ] || [ ! -s "$KEY" ]; then
    [ -n "$CERT_CN" ] || die "self-signed TLS needs RELAY_CERT_CN (or RELAY_DOMAIN) - the relay's public hostname."
    log "generating self-signed cert (CN=$CERT_CN) ..."
    openssl req -x509 -nodes -newkey rsa:2048 -days 825 -keyout "$KEY" -out "$CRT" \
      -subj "/CN=$CERT_CN" -addext "subjectAltName=DNS:$CERT_CN" >/dev/null 2>&1 \
      || die "openssl cert generation failed."
    chmod 600 "$KEY"; chmod 644 "$CRT"
  fi
}

install_site_and_reload() {
  install -m0644 "$TMP/nginx.conf" "$NGINX_SITE"
  ln -sf ../sites-available/desktopark-dmz /etc/nginx/sites-enabled/desktopark-dmz
  rm -f /etc/nginx/sites-enabled/default
  nginx -t || die "nginx config test failed."
  systemctl enable nginx >/dev/null 2>&1 || true
  systemctl reload nginx 2>/dev/null || systemctl restart nginx
}

# Mode resolution. Unset defaults to selfsigned (no real cert exists yet - the
# letsencrypt/provided paths below are BENCHED, not deleted). The default is
# weaker than we want to ship long-term, so it is announced loudly every run
# rather than left to be discovered later.
TLS_MODE="${RELAY_TLS_MODE:-selfsigned}"
if [ "$TLS_MODE" = "selfsigned" ]; then
  log ""
  log "############################################################"
  log "# TLS: SELF-SIGNED  (RELAY_TLS_MODE=${RELAY_TLS_MODE:-unset -> selfsigned})"
  log "#"
  log "# Browsers show a one-time warning. Both native clients connect"
  log "# regardless - they set danger_accept_invalid_certs, so they do NOT"
  log "# verify this cert and would not verify a real one either."
  log "#"
  log "# What this leaves exposed: /guac and /bridge decode the desktop"
  log "# server-side, so THIS TLS session is the only thing protecting"
  log "# keystrokes, clipboard and pixels. Anyone who can MITM the path"
  log "# can read them. /rdp-tunnel is less exposed - RDP does its own"
  log "# TLS+NLA inside the tunnel."
  log "#"
  log "# Fix when a cert exists: set RELAY_TLS_MODE=letsencrypt (or"
  log "# provided) in $ENV_FILE and re-run. Nothing else changes."
  log "############################################################"
  log ""
fi
case "$TLS_MODE" in
    selfsigned)
      make_selfsigned
      render_tls_snippet "$CRT" "$KEY" 0
      ;;

    provided)
      [ -n "${RELAY_TLS_CERT:-}" ] && [ -n "${RELAY_TLS_KEY:-}" ] \
        || die "RELAY_TLS_MODE=provided needs RELAY_TLS_CERT and RELAY_TLS_KEY."
      [ -s "$RELAY_TLS_CERT" ] || die "RELAY_TLS_CERT not found: $RELAY_TLS_CERT"
      [ -s "$RELAY_TLS_KEY" ]  || die "RELAY_TLS_KEY not found: $RELAY_TLS_KEY"
      # Cert and key must actually belong together, or nginx starts and every
      # handshake fails - a confusing way to find out.
      c_mod="$(openssl x509 -noout -modulus -in "$RELAY_TLS_CERT" 2>/dev/null | openssl md5)"
      k_mod="$(openssl rsa  -noout -modulus -in "$RELAY_TLS_KEY"  2>/dev/null | openssl md5)"
      if [ -n "$c_mod" ] && [ -n "$k_mod" ] && [ "$c_mod" != "$k_mod" ]; then
        die "RELAY_TLS_CERT and RELAY_TLS_KEY do not match."
      fi
      chmod 600 "$RELAY_TLS_KEY" 2>/dev/null || true
      log "TLS mode: provided ($RELAY_TLS_CERT)"
      render_tls_snippet "$RELAY_TLS_CERT" "$RELAY_TLS_KEY" 1
      ;;

    letsencrypt)
      [ -n "${RELAY_DOMAIN:-}" ]   || die "RELAY_TLS_MODE=letsencrypt needs RELAY_DOMAIN (the public hostname)."
      [ -n "${RELAY_LE_EMAIL:-}" ] || die "RELAY_TLS_MODE=letsencrypt needs RELAY_LE_EMAIL (expiry notices)."
      LE_DIR="/etc/letsencrypt/live/$RELAY_DOMAIN"
      if [ ! -s "$LE_DIR/fullchain.pem" ]; then
        log "no Let's Encrypt cert for $RELAY_DOMAIN yet - bootstrapping ..."
        # Chicken-and-egg: certbot's HTTP-01 challenge is served by nginx, but
        # nginx will not start without a cert. Stand it up on a self-signed one
        # first, issue, then switch the snippet over.
        make_selfsigned
        render_tls_snippet "$CRT" "$KEY" 0
        install_site_and_reload
        install -d -m0755 "$ACME_WEBROOT"
        if ! command -v certbot >/dev/null; then
          log "installing certbot ..."
          DEBIAN_FRONTEND=noninteractive apt-get update -qq
          DEBIAN_FRONTEND=noninteractive apt-get install -y -qq certbot >/dev/null \
            || die "certbot install failed."
        fi
        # Open :80 at the host firewall BEFORE issuing, not in step 5b below.
        # 5b runs after this block, and a failed certbot calls die() - so with
        # ufw active and only :443 allowed, the very first run would block its
        # own HTTP-01 challenge, abort, and never reach the rule that would
        # have let the retry through. Deadlock, once, forever.
        if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -qi '^Status: active'; then
          ufw allow 80/tcp >/dev/null 2>&1 || true
        fi
        # --deploy-hook is recorded in the renewal config, so every future
        # automatic renewal reloads nginx without anyone remembering to.
        certbot certonly --webroot -w "$ACME_WEBROOT" -d "$RELAY_DOMAIN" \
          --non-interactive --agree-tos -m "$RELAY_LE_EMAIL" \
          --deploy-hook "systemctl reload nginx" \
          || die "certbot failed for $RELAY_DOMAIN. Check: DNS points here, inbound :80 is open to the internet (NOT just :443 - HTTP-01 runs over plain HTTP), and no other service holds :80."
      else
        log "existing Let's Encrypt cert found for $RELAY_DOMAIN."
      fi
      log "TLS mode: letsencrypt ($RELAY_DOMAIN)"
      render_tls_snippet "$LE_DIR/fullchain.pem" "$LE_DIR/privkey.pem" 1
      ;;

    *)
      die "invalid RELAY_TLS_MODE: '$TLS_MODE' (expected selfsigned, or the benched letsencrypt / provided)."
      ;;
esac

# The snippet is re-rendered on every run, so nginx always has to re-read it.
# install_site_and_reload is idempotent (and runs nginx -t first), so there is
# no longer a reason to condition this on a config hash.
log "installing nginx site + reloading."
install_site_and_reload

# ---- 5b. host firewall (ufw) ----
# The box needs exactly ONE inbound port from the internet: 443. :80 is only
# required while RELAY_TLS_MODE=letsencrypt (HTTP-01 issuance + renewals run
# over plain HTTP); in every other mode it serves nothing but a courtesy
# redirect, which is not worth an open port on an internet-facing box.
# Outbound (3389 to desktops, 5500 to the hyperv agent, 443 to blob/web, DNS,
# NTP) is untouched: ufw's default is allow-outgoing.
#
# This section only MAINTAINS rules once ufw is active. Turning the firewall
# ON is a one-time conscious step, printed below, never done behind the
# operator's back.
if command -v ufw >/dev/null; then
  if ufw status 2>/dev/null | grep -qi '^Status: active'; then
    ufw allow 443/tcp >/dev/null 2>&1 || true
    if [ "$TLS_MODE" = "letsencrypt" ]; then
      ufw allow 80/tcp >/dev/null 2>&1 || true
    else
      ufw delete allow 80/tcp >/dev/null 2>&1 || true
    fi
  else
    log "ufw is installed but INACTIVE. To restrict the INTERNET to :443 while leaving"
    log "internal (RFC1918) traffic completely unrestricted, run once:"
    log "  ufw default deny incoming && ufw default allow outgoing"
    log "  ufw allow from 10.0.0.0/8 && ufw allow from 172.16.0.0/12 && ufw allow from 192.168.0.0/16"
    log "  ufw allow 443/tcp && ufw --force enable"
  fi
else
  log "WARN: ufw not installed - the box has no host firewall of its own."
fi

# ---- 5c. fail2ban - take abusers off the wire at the kernel firewall ----
# nginx's limit_req absorbs bursts; fail2ban drops the source entirely (its
# packets die in netfilter, before nginx even completes a TLS handshake).
# Bans persist across restarts in fail2ban's own SQLite - no Redis, no extra
# runtime on the box.
#
# Two jails, ported from a proxy app's middleware:
#
#   desktopark-relay  FAILED requests only (successes never count):
#                     400/401/403/405 on the tunnel endpoints (bad/expired/
#                     replayed token, disallowed host/port, wrong method) plus
#                     any 404/444 - the catch-all answers 444, and this site has
#                     exactly TWO real paths, so five misses is a scanner, not a
#                     typo. 5 fails / 10 min -> 24 h ban.
#
#   desktopark-probe  INSTANT, PERMANENT ban (maxretry 1, bantime -1) on
#                     scanner-signature paths - .env/.git/wp-admin/phpmyadmin/
#                     ... - proxy-app's is_suspicious_path list. No legitimate
#                     client ever requests these, so one hit is enough and
#                     there is nothing to forgive later.
#
# Thresholds are TIGHT on purpose: office traffic never traverses the relay
# (LAN clients connect direct), so a source address here is one remote user.
# If a shared-egress fleet ever falls back to the relay, loosen maxretry
# before it lands. Repeat offenders escalate via bantime.increment.
if ! command -v fail2ban-server >/dev/null; then
  command -v apt-get >/dev/null || die "fail2ban absent and no apt-get - install fail2ban manually."
  log "installing fail2ban ..."
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq fail2ban >/dev/null \
    || die "fail2ban install failed."
fi
install -d -m0755 /etc/fail2ban/filter.d /etc/fail2ban/jail.d
cat > /etc/fail2ban/filter.d/desktopark-relay.conf <<'EOF'
# Failed requests on the DesktopArk relay, from the nginx access log.
# Matches both log formats in play: desktopark_notoken on the tunnel
# endpoints (query already stripped) and default combined elsewhere.
#
# The `\[[^\]]*\]` for the timestamp MUST allow ZERO characters. fail2ban's
# date detector removes the matched timestamp from the line BEFORE applying
# failregex, so what is actually tested is `1.2.3.4 - - [] "GET ..."` with
# EMPTY brackets - which is why the stock nginx-botsearch filter is written
# `\[\]`. A `+` there matches the line on disk and never the line fail2ban
# tests: the jail loads clean, status looks healthy, and it bans nobody.
# `*` is correct against both forms. Verify with fail2ban-regex, never by
# eyeballing the access log.
# Rendered by install-relay.sh - edit there, not here.
[Definition]
failregex = ^<HOST> - \S+ \[[^\]]*\] "[A-Z]+ /(?:rdp-tunnel|guac|bridge)\S* [^"]*" (?:400|401|403|405)
            ^<HOST> - \S+ \[[^\]]*\] "[A-Z]+ [^"]*" (?:404|444)
ignoreregex =
EOF
cat > /etc/fail2ban/filter.d/desktopark-probe.conf <<'EOF'
# Scanner-signature paths - nothing legitimate ever requests these, so one hit
# identifies a probe regardless of the response status (the :80 redirect
# answers 301, the catch-all answers 404; both are probes all the same).
# List mirrors a proxy app's is_suspicious_path utility.
# Rendered by install-relay.sh - edit there, not here.
[Definition]
failregex = (?i)^<HOST> - \S+ \[[^\]]*\] "[A-Z]+ [^"]*(?:\.env|\.git|\.php|\.asp|\.sql|\.bak|\.dump|\.ini|wp-admin|wp-login|wp-content|phpmyadmin|cgi-bin|/\.aws|/actuator|/owa|HNAP1)[^"]*" \d+
ignoreregex =
EOF
# INTERNAL TRAFFIC IS NEVER BANNED (deliberate, 2026-08-04): this pass protects
# against the INTERNET only, so every private range is in ignoreip. A dev
# retrying a burnt token from the LAN must not ban the office. If office tests
# arrive via hairpin NAT (source = your public egress IP), add that IP too:
# RELAY_F2B_IGNOREIP="x.x.x.x" in the deploy .env.
cat > /etc/fail2ban/jail.d/desktopark-relay.local <<EOF
# Rendered by install-relay.sh - edit there, not here.
# Unban a source:   fail2ban-client set <jail> unbanip <ip>
# See who's banned: fail2ban-client status desktopark-relay desktopark-probe
[DEFAULT]
ignoreip = 127.0.0.1/8 ::1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 ${RELAY_F2B_IGNOREIP:-}

[desktopark-relay]
enabled  = true
port     = http,https
filter   = desktopark-relay
logpath  = /var/log/nginx/access.log
maxretry = 5
findtime = 600
bantime  = 86400
bantime.increment = true
bantime.maxtime   = 4w

[desktopark-probe]
enabled  = true
port     = http,https
filter   = desktopark-probe
logpath  = /var/log/nginx/access.log
maxretry = 1
findtime = 600
# PERMANENT (bantime -1 = never expires). Unlike the relay jail, there is no
# forgivable version of this: no client, config mistake or fat finger asks for
# /.env or /wp-admin. bantime.increment is deliberately absent - escalation is
# meaningless when the first ban is already forever.
#
# Two things to know about "forever":
#   - Addresses get REASSIGNED. A scanner's VPS/residential IP can belong to
#     someone real years later, and nothing here expires to catch that. Unban
#     by hand: fail2ban-client set desktopark-probe unbanip <ip>
#   - The list only grows. Fine at this scale; if it ever reaches thousands,
#     move banaction to an ipset/nftables set so it stays one rule.
bantime  = -1
EOF
systemctl enable fail2ban >/dev/null 2>&1 || true
systemctl restart fail2ban || die "fail2ban failed to start (check: fail2ban-client -d)."
log "fail2ban active: 5 fails/10min -> 24h ban; scanner paths -> instant PERMANENT ban."

# ---- 6. health ----
sleep 1
if curl -fsSk --max-time 5 https://localhost/relay-health | grep -q '^ok'; then
  log "OK: https://localhost/relay-health returned 'ok'."
else
  log "WARN: health check did not return 'ok'. Relay direct:"
  curl -s --max-time 5 http://127.0.0.1:8765/health || true
fi

journalctl -u desktopark-relay -n 15 --no-pager || true
log "done. Watch it live:  journalctl -u desktopark-relay -f"
