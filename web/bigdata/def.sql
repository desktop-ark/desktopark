-- ============================================================================
-- DesktopArk — Schema Definitions
-- ============================================================================
-- Two databases on one Postgres server:
--   desktop_auth — the SYSTEM db (DATABASE_URL points here)
--   desktop      — the TENANT db (all workspaces, isolated by workspace column)
-- ============================================================================

-- ============================================================================
-- SHARED AUTH DB (desktop_auth) — run against desktop_auth
-- ============================================================================

-- NextAuth (@auth/pg-adapter) tables. The adapter does NOT create these.
-- Session strategy is JWT, so `sessions` stays empty; kept for the adapter.
-- Token columns are generous: OAuth id/access tokens with group claims run to
-- several KB.
CREATE TABLE IF NOT EXISTS users (
  id              SERIAL PRIMARY KEY,
  name            VARCHAR(1024),
  email           VARCHAR(1024),
  "emailVerified" TIMESTAMPTZ,
  image           VARCHAR(4096)
);

CREATE TABLE IF NOT EXISTS accounts (
  id                  SERIAL PRIMARY KEY,
  "userId"            INTEGER NOT NULL,
  type                VARCHAR(255) NOT NULL,
  provider            VARCHAR(255) NOT NULL,
  "providerAccountId" VARCHAR(1024) NOT NULL,
  refresh_token       VARCHAR(16384),
  access_token        VARCHAR(16384),
  expires_at          BIGINT,
  id_token            VARCHAR(16384),
  scope               VARCHAR(4096),
  session_state       VARCHAR(1024),
  token_type          VARCHAR(255)
);
CREATE INDEX IF NOT EXISTS idx_accounts_provider
  ON accounts (provider, "providerAccountId");

CREATE TABLE IF NOT EXISTS sessions (
  id             SERIAL PRIMARY KEY,
  "userId"       INTEGER NOT NULL,
  expires        TIMESTAMPTZ NOT NULL,
  "sessionToken" VARCHAR(1024) NOT NULL
);

CREATE TABLE IF NOT EXISTS verification_token (
  identifier VARCHAR(1024) NOT NULL,
  expires    TIMESTAMPTZ NOT NULL,
  token      VARCHAR(1024) NOT NULL,
  PRIMARY KEY (identifier, token)
);

-- local_accounts — username/password sign-in (Credentials provider "local").
-- INTERNAL ADMIN USE ONLY: never expose an instance with
-- AUTH_LOCAL_LOGIN_ENABLED=true to the public internet. Managed only with
-- scripts/local-account.mjs. `email` is the identity used by workspace_members.
-- Soft delete only (deleted_at); a disabled username can be re-created.
CREATE TABLE IF NOT EXISTS local_accounts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username            VARCHAR(255) NOT NULL,   -- lowercase
  email               VARCHAR(320) NOT NULL,   -- lowercase
  password_hash       VARCHAR(512) NOT NULL,   -- scrypt$N$r$p$salt$hash
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  password_changed_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at          TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_local_accounts_username_live
  ON local_accounts (username) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_local_accounts_email_live
  ON local_accounts (email) WHERE deleted_at IS NULL;

-- workspaces
CREATE TABLE IF NOT EXISTS workspaces (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            VARCHAR(100) NOT NULL,
  slug            VARCHAR(100) NOT NULL UNIQUE,
  db_identifier   VARCHAR(100) NOT NULL,

  -- Flexible settings bag
  settings        JSONB NOT NULL DEFAULT '{}',

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workspaces_slug ON workspaces (slug);
-- 2026-12-20: plan_tier, plan_status, seat_limit, trial_ends_at and stripe_* were
-- removed (no plans, tiers, seat limits or billing). Existing databases can keep
-- those columns; nothing reads or writes them any more.

-- workspace_members
CREATE TABLE IF NOT EXISTS workspace_members (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    UUID         NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_email      VARCHAR(320) NOT NULL,
  role            VARCHAR(20)  NOT NULL DEFAULT 'member',  -- admin | member
  status          VARCHAR(20)  NOT NULL DEFAULT 'active',  -- active | inactive

  invited_by      VARCHAR(320),
  invited_at      TIMESTAMPTZ,
  joined_at       TIMESTAMPTZ DEFAULT now(),

  preferences     JSONB        NOT NULL DEFAULT '{}',

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  UNIQUE (workspace_id, user_email)
);

-- Linked (guest) workspaces: settings.clusterHostWorkspace = <host slug> (SQL-only, see
-- lib/workspace-links.ts). Looked up on every agent check-in of the host.
CREATE INDEX IF NOT EXISTS idx_workspaces_cluster_host ON workspaces ((settings->>'clusterHostWorkspace'))
  WHERE settings ? 'clusterHostWorkspace';

CREATE INDEX IF NOT EXISTS idx_workspace_members_workspace ON workspace_members (workspace_id);
CREATE INDEX IF NOT EXISTS idx_workspace_members_email ON workspace_members (user_email);

-- user_activity_log (referenced by dostuff.ts logActivity)
CREATE TABLE IF NOT EXISTS user_activity_log (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace       VARCHAR(100) NOT NULL,
  user_email      VARCHAR(320) NOT NULL,
  action          VARCHAR(100) NOT NULL,
  resource_type   VARCHAR(100),
  resource_id     VARCHAR(255),
  details         JSONB NOT NULL DEFAULT '{}',
  ip_address      VARCHAR(45),

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_activity_log_workspace ON user_activity_log (workspace);
CREATE INDEX IF NOT EXISTS idx_activity_log_email ON user_activity_log (user_email);

-- desktop_tokens — long-lived bearer tokens for the native desktop client
-- token_hash = sha256 of plaintext token (plaintext returned only once at mint)
--
-- TWO CLASSES, distinguished by `kind`:
--   'user'   — a person's laptop. Bound to a workspace_members row, 30-day
--              expiry, capped per user, scope 'full' (acts as that user).
--   'device'  — an appliance (IGEL thin client) provisioned by UMS. NO expiry
--              (expires_at IS NULL): the fleet is managed at the device layer,
--              so a per-app clock would only add a re-push treadmill that can
--              take the whole fleet down if it's ever missed. Revocation is the
--              kill switch. NOT bound to a person (a shared kiosk has no single
--              owner, and an owner who leaves must not brick the device), so it
--              carries scope 'tunnel' — it may ONLY mint/release relay
--              sessions, never act on the rest of the API.
CREATE TABLE IF NOT EXISTS desktop_tokens (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash      VARCHAR(128) NOT NULL UNIQUE,
  -- 'user' rows: the owner's email. 'device' rows: a synthetic `device:<label>`
  -- principal, so activity_log still names the appliance that acted.
  user_email      VARCHAR(320) NOT NULL,
  workspace_id    UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workspace_slug  VARCHAR(100) NOT NULL,
  db_identifier   VARCHAR(100) NOT NULL,
  device_label    VARCHAR(255),
  kind            VARCHAR(32)  NOT NULL DEFAULT 'user',   -- 'user' | 'device'
  scope           VARCHAR(64)  NOT NULL DEFAULT 'full',   -- 'full' | 'tunnel'
  created_by      VARCHAR(320),                           -- admin who minted a device token

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at    TIMESTAMPTZ,
  -- NULL = never expires (device tokens only; revoke to kill).
  expires_at      TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ,
  -- The minting web session REALLY passed an MFA challenge. Whether MFA applies
  -- is read live (workspace settings + user_mfa), so a token minted without a
  -- challenge stops working in any workspace that requires MFA.
  mfa_passed      BOOLEAN NOT NULL DEFAULT false
);
-- MIGRATION 2026-12-19 (existing DBs; CREATE above is a no-op there):
ALTER TABLE desktop_tokens ADD COLUMN IF NOT EXISTS mfa_passed BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_desktop_tokens_hash ON desktop_tokens (token_hash);
CREATE INDEX IF NOT EXISTS idx_desktop_tokens_user_email ON desktop_tokens (user_email);
CREATE INDEX IF NOT EXISTS idx_desktop_tokens_workspace ON desktop_tokens (workspace_id);
-- Device-token admin list: workspace-scoped, live rows only.
CREATE INDEX IF NOT EXISTS idx_desktop_tokens_ws_kind
  ON desktop_tokens (workspace_id, kind) WHERE revoked_at IS NULL;

-- machine_keys — per-workspace credentials for on-prem MACHINES (system DB).
-- Replaces handing customers the global VDI_INTERNAL_SECRET. The server derives
-- the tenant from the key row, never from the request body (lib/machine-keys.ts).
--   kind 'agent' — bound to ONE cluster_id; agent routes only.
--   kind 'relay' — bound to ONE relay_endpoints row; tunnel-event only, scoped to
--                  that workspace's sessions.
-- key_hash = sha256 of the plaintext (shown once at mint). No expiry; revoke = soft.
CREATE TABLE IF NOT EXISTS machine_keys (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind               VARCHAR(32)  NOT NULL,            -- 'agent' | 'relay'
  label              VARCHAR(255) NOT NULL,
  cluster_id         VARCHAR(255),                     -- agent keys
  relay_endpoint_id  UUID,                             -- relay keys
  key_hash           VARCHAR(128) NOT NULL UNIQUE,
  key_prefix         VARCHAR(64)  NOT NULL,            -- admin-visible hint, e.g. dak_AbC123
  created_by         VARCHAR(320),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at       TIMESTAMPTZ,
  revoked_at         TIMESTAMPTZ,
  CONSTRAINT machine_keys_binding CHECK (
    (kind = 'agent' AND cluster_id IS NOT NULL AND relay_endpoint_id IS NULL) OR
    (kind = 'relay' AND relay_endpoint_id IS NOT NULL AND cluster_id IS NULL)
  )
);
-- Auth lookup is by key_hash (UNIQUE above already indexes it).
-- Admin list + mint cap: workspace-scoped, live rows only.
CREATE INDEX IF NOT EXISTS idx_machine_keys_ws_live
  ON machine_keys (workspace_id, created_at DESC) WHERE revoked_at IS NULL;

-- relay_endpoints — the relays a workspace's clients connect through
-- (Settings → Connection → Relays). Soft delete only (deleted_at).
CREATE TABLE IF NOT EXISTS relay_endpoints (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  UUID          NOT NULL REFERENCES workspaces(id),
  label         VARCHAR(255)  NOT NULL,
  wss_base_url  VARCHAR(2048) NOT NULL,
  region        VARCHAR(255),
  priority      INTEGER       NOT NULL DEFAULT 100,
  is_default    BOOLEAN       NOT NULL DEFAULT false,
  enabled       BOOLEAN       NOT NULL DEFAULT true,
  guac_url      VARCHAR(2048),
  bridge_url    VARCHAR(2048),
  token_mode    VARCHAR(50)   NOT NULL DEFAULT 'eddsa',
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_relay_endpoints_ws_live
  ON relay_endpoints (workspace_id, priority) WHERE deleted_at IS NULL;

-- relay_endpoints.token_mode — how the relay verifies tunnel tokens.
--   'eddsa'        per-relay: Ed25519 signed by the web app (key never leaves it),
--                  aud = relay id. Relay holds only the public key. NEW relays.
--   'legacy-hs256' old shared TUNNEL_HMAC_SECRET (+ TUNNEL_ENC_KEY). Existing rows.
ALTER TABLE relay_endpoints ADD COLUMN IF NOT EXISTS token_mode VARCHAR(50) NOT NULL DEFAULT 'legacy-hs256';
ALTER TABLE relay_endpoints ALTER COLUMN token_mode SET DEFAULT 'eddsa';

-- desktop_auth_codes — one-time PKCE codes for the NATIVE (mobile) sign-in handoff.
--
-- WHY THIS EXISTS: a mobile client finishes OAuth in a system browser and gets the
-- result back through an OS URL-scheme redirect (desktopark://auth#...). Custom
-- schemes are NOT exclusive on iOS or Android — any installed app may register the
-- same one, and the OS picks a winner arbitrarily. So whatever travels through that
-- redirect must be USELESS to whoever catches it.
--
-- Therefore we never send a bearer token through the scheme. We send a code that is:
--   - short-lived (AUTH_CODE_TTL_SECONDS)
--   - single-use (consumed_at, claimed atomically)
--   - bound to a PKCE challenge the app never transmitted (code_challenge)
-- The app exchanges code + the ORIGINAL verifier for the real token. An app that
-- squatted the scheme holds a code it cannot spend: it never saw the verifier.
--
-- Rows are NEVER deleted — consumed/expired codes stay as the audit trail of every
-- native sign-in attempt. They are tiny and bounded by the per-user live cap.
CREATE TABLE IF NOT EXISTS desktop_auth_codes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- sha256 of the plaintext code. Plaintext is returned ONCE and never stored,
  -- so a dump of this table cannot be replayed into a token.
  code_hash       VARCHAR(128) NOT NULL UNIQUE,
  -- base64url(sha256(code_verifier)) supplied by the app. S256 only — we do not
  -- implement the 'plain' method, which would defeat the entire mechanism.
  code_challenge  VARCHAR(128) NOT NULL,
  -- Which allowlisted native client this code was minted for; re-checked at exchange
  -- so a code minted for one client can never be spent as another.
  client_key      VARCHAR(64)  NOT NULL,

  -- The identity the resulting token will carry. Captured at AUTHORIZE time from the
  -- live web session, so the exchange never has to trust anything the client sends.
  user_email      VARCHAR(320) NOT NULL,
  workspace_id    UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workspace_slug  VARCHAR(100) NOT NULL,
  db_identifier   VARCHAR(100) NOT NULL,
  device_label    VARCHAR(255),

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,
  -- Set by the atomic claim. Non-null = spent, and it stays spent even if the
  -- verifier then fails, so a stolen code gets exactly one attempt.
  consumed_at     TIMESTAMPTZ,
  -- Set when a consumed code failed verifier comparison — i.e. somebody other than
  -- the requesting app tried to spend it. Worth alerting on.
  failed_at       TIMESTAMPTZ,
  -- Copied onto the token at exchange (see desktop_tokens.mfa_passed).
  mfa_passed      BOOLEAN NOT NULL DEFAULT false
);
-- MIGRATION 2026-12-19 (existing DBs):
ALTER TABLE desktop_auth_codes ADD COLUMN IF NOT EXISTS mfa_passed BOOLEAN NOT NULL DEFAULT false;

-- The exchange claim looks a code up by hash; UNIQUE above already indexes it.
-- This one serves the per-user live-code cap at authorize time.
CREATE INDEX IF NOT EXISTS idx_desktop_auth_codes_user_live
  ON desktop_auth_codes (user_email, expires_at) WHERE consumed_at IS NULL;

-- MIGRATION 2026-07-26 (run against desktop_auth, WITH the deploy):
-- The CREATE TABLE above is IF NOT EXISTS, so it is a NO-OP on an existing
-- desktop_auth. These columns must be added explicitly or every device-token
-- mint 500s on the INSERT, and idx_desktop_tokens_ws_kind fails to build.
--   ALTER TABLE desktop_tokens
--     ADD COLUMN IF NOT EXISTS kind       VARCHAR(32)  NOT NULL DEFAULT 'user',
--     ADD COLUMN IF NOT EXISTS scope      VARCHAR(64)  NOT NULL DEFAULT 'full',
--     ADD COLUMN IF NOT EXISTS created_by VARCHAR(320);
--   -- device tokens never expire; a NULL expiry is legal ONLY for kind='device'
--   ALTER TABLE desktop_tokens ALTER COLUMN expires_at DROP NOT NULL;
--   -- + idx_desktop_tokens_ws_kind above.
-- Existing rows backfill to kind='user' / scope='full', so laptop tokens keep
-- their current behaviour and no data migration is needed.


-- user_mfa — per-user TOTP multi-factor authentication (not workspace-scoped)
CREATE TABLE IF NOT EXISTS user_mfa (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email        VARCHAR(320) NOT NULL UNIQUE,
  totp_secret_enc   VARCHAR(512) NOT NULL,
  totp_enabled      BOOLEAN NOT NULL DEFAULT false,
  recovery_codes    JSONB NOT NULL DEFAULT '[]',
  attempt_count     INT NOT NULL DEFAULT 0,
  attempts_reset_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  enabled_at        TIMESTAMPTZ,
  challenge_passed_at TIMESTAMPTZ,             -- set server-side on TOTP/recovery success; single-use, consumed by the JWT callback
  challenge_sid     UUID,                       -- the session (JWT mfaSid) that passed it; only that session may consume it
  last_totp_step    BIGINT NOT NULL DEFAULT 0, -- anti-replay: highest TOTP time-step already accepted
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_mfa_email ON user_mfa (user_email);
-- MIGRATION 2026-12-19 (existing DBs):
ALTER TABLE user_mfa ADD COLUMN IF NOT EXISTS challenge_sid UUID;

-- rate_limit_buckets — API rate limits (lib/rate-limit.ts, rules in lib/rate-limits.ts).
-- SYSTEM DB (desktop_auth). One row per "<rule>:<identifier>", rolled forward in place
-- by a single atomic upsert per request: hits in the current fixed window + the
-- previous window's count, combined into a sliding-window estimate. Rows are never
-- deleted; the table holds one small row per caller that ever hit a limited route.
-- Counted in Postgres so on-prem installs need no cloud service for limits.
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket        VARCHAR(512) PRIMARY KEY,         -- "<rule>:<workspace>:<principal>" or "<rule>:<ip>"
  window_start  TIMESTAMPTZ NOT NULL,             -- start of the current fixed window (DB clock)
  hits          INT NOT NULL DEFAULT 0,           -- hits in the current window (denied ones too)
  prev_hits     INT NOT NULL DEFAULT 0,           -- hits in the window just before it
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================================
-- TENANT DATA DB — run against each tenant DB (routed via dbIdentifier)
-- These tables have NO FK to the auth DB. Use workspace slug as tenant key.
-- ============================================================================

-- provider_connections (used by lib/providers/factory.ts)
-- One per tenant workspace — stores provider type + encrypted config JSONB.
CREATE TABLE IF NOT EXISTS provider_connections (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace        VARCHAR(100) NOT NULL UNIQUE,
  provider_type    VARCHAR(30)  NOT NULL,  -- 'hyperv' | 'proxmox' | 'morpheus' | 'azure-avd' | 'aws-workspaces' (benched)
  config_encrypted JSONB NOT NULL DEFAULT '{}',
  verified         BOOLEAN NOT NULL DEFAULT false,
  last_tested_at   TIMESTAMPTZ,

  created_by       VARCHAR(320) NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- 'proxmox' was missing here while the setup UI already offered it, so choosing
  -- Proxmox failed the CHECK and surfaced as a generic save error. Keep this list
  -- in sync with VALID_PROVIDER_TYPES in app/api/desktops/connection/route.ts.
  CONSTRAINT valid_provider_type CHECK (provider_type IN ('hyperv', 'proxmox', 'morpheus', 'aws-workspaces', 'azure-avd'))
);

CREATE INDEX IF NOT EXISTS idx_provider_connections_workspace ON provider_connections (workspace);

-- MIGRATION (run once per EXISTING tenant DB):
--   ALTER TABLE provider_connections DROP CONSTRAINT IF EXISTS valid_provider_type;
--   ALTER TABLE provider_connections ADD  CONSTRAINT valid_provider_type
--     CHECK (provider_type IN ('hyperv', 'proxmox', 'morpheus', 'aws-workspaces', 'azure-avd'));
--
-- BACKFILL (run once per EXISTING tenant DB, AFTER the constraint fix):
-- Workspaces that ran before provider_connections existed have no row, which the
-- first-run gate reads as "never set up". Record what they already are — Proxmox
-- if any pool clones off a template, Hyper-V otherwise. The factory derives the
-- same answer at runtime, but only a row makes it explicit + immutable.
--   INSERT INTO provider_connections (workspace, provider_type, config_encrypted, verified, created_by)
--   SELECT w.workspace,
--          CASE WHEN EXISTS (SELECT 1 FROM vdi_pools p
--                            WHERE p.workspace = w.workspace AND p.proxmox_template_vmid IS NOT NULL)
--               THEN 'proxmox' ELSE 'hyperv' END,
--          '{}'::jsonb, true, 'backfill'
--   FROM (SELECT workspace FROM vdi_pools
--         UNION SELECT workspace FROM vdi_desktops
--         UNION SELECT workspace FROM hyperv_clusters) w
--   ON CONFLICT (workspace) DO NOTHING;

-- desktop_sessions — tracks remote-desktop CONNECTION sessions (raw + guac modes).
-- Layer 1 (control plane) writes the row at token-mint time; layer 2 (the DMZ
-- relay) stamps opened_at / disconnected_at authoritatively via the
-- /api/internal/vdi/tunnel-event callback, matched on jti.
-- (Renamed from guacamole_sessions: see migration note in the PR / chat.)
CREATE TABLE IF NOT EXISTS desktop_sessions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace           VARCHAR(100)  NOT NULL,
  user_email          VARCHAR(320)  NOT NULL,
  desktop_id          VARCHAR(255)  NOT NULL,
  desktop_name        VARCHAR(255)  NOT NULL,
  connection_id       VARCHAR(255)  NOT NULL,           -- local reference id
  jti                 VARCHAR(512)  NOT NULL,           -- token id the relay reports back on
  status              VARCHAR(20)   NOT NULL DEFAULT 'active',  -- active(live) | disconnected | expired ('reserved' is LEGACY, no longer written — see below)
  ended_reason        VARCHAR(20),                      -- client | relay | logoff | abandoned | admin | failed | recycle
  client_kind         VARCHAR(20),                      -- desktop | browser (approx, from mint mode)
  ip_address          VARCHAR(45),                      -- CLIENT source IP (x-forwarded-for)
  target_ip           VARCHAR(45),                      -- DESTINATION IP the session dials (occupancy key)
  managed             BOOLEAN       NOT NULL DEFAULT false, -- true = pool-managed desktop (single-occupancy + reserve/recycle); false = server/raw VM (no lock, multi-user OK)
  os_username         VARCHAR(255),                     -- Windows username entered on the connect form (display only; never the password)
  user_agent          VARCHAR(512),
  bytes_up            BIGINT,
  bytes_down          BIGINT,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),  -- token minted (intent)
  opened_at           TIMESTAMPTZ,                           -- relay pump opened (NULL = never connected)
  last_active_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  expires_at          TIMESTAMPTZ   NOT NULL,
  disconnected_at     TIMESTAMPTZ,
  relay_confirmed_at  TIMESTAMPTZ,                           -- relay authoritatively reported close

  -- 'reserved' is LEGACY (2026-07-28). It meant "user disconnected but the box is HELD for
  -- them", written by the relay's close callback and recycled when its grace clock ran out.
  -- That made the DMZ relay the arbiter of desktop lifecycle — and the relay only carries
  -- REMOTE users, so a LAN user's box was never recycled at all. Desktop lifecycle is decided
  -- from the GUEST now (session prober: signed-in user + state + idle), which answers the same
  -- way no matter how the user connected. Kept in the CHECK so existing rows stay valid;
  -- nothing writes it. Sessions are pure telemetry — they no longer decide anything.
  CONSTRAINT valid_session_status CHECK (status IN ('active', 'reserved', 'disconnected', 'expired'))
);

CREATE INDEX IF NOT EXISTS idx_dsess_user_active ON desktop_sessions (workspace, user_email) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_dsess_ws_active   ON desktop_sessions (workspace)             WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_dsess_jti_active  ON desktop_sessions (jti)                   WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_dsess_expires     ON desktop_sessions (expires_at)            WHERE status IN ('active','reserved');
CREATE INDEX IF NOT EXISTS idx_dsess_desktop     ON desktop_sessions (desktop_id);
-- REMOVED: idx_dsess_target_active (unique on target_ip WHERE active/reserved AND managed).
-- Single-occupancy for POOL-MANAGED desktops moved to the TENANT db (vdi_desktops), which is
-- where the broker claims + the snapshot lands — one occupancy authority, no cross-db drift.
-- The old target_ip lock lived in THIS (system) db, separate from the broker, so the two
-- ledgers could disagree: a stale 'active' row (lost relay-close) would zombie-lock an IP that
-- the broker had already freed, and DHCP IP-reuse could false-block a different desktop. See
-- broker.ensureManagedAssignment (mint-time authority) + the atomic lease claim. Servers/raw VMs
-- were never locked (multi-user) and are unaffected.
--   MIGRATION (run once):  DROP INDEX IF EXISTS idx_dsess_target_active;

-- auth_attempts — login attempt audit (success + failure), for security review
-- and future brute-force lockout. failure_stage is SERVER-SIDE ONLY; never
-- returned to the client.
CREATE TABLE IF NOT EXISTS auth_attempts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         VARCHAR(320),
  workspace     VARCHAR(100),
  outcome       VARCHAR(20)  NOT NULL,   -- success | fail
  failure_stage VARCHAR(40),             -- tenant | domain | password | mfa | locked | unknown
  ip_address    VARCHAR(45),
  user_agent    VARCHAR(512),
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),

  CONSTRAINT valid_auth_outcome CHECK (outcome IN ('success', 'fail'))
);

CREATE INDEX IF NOT EXISTS idx_auth_attempts_email_time ON auth_attempts (email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_attempts_ip_time    ON auth_attempts (ip_address, created_at DESC);

-- Which sign-in path wrote the row: 'oauth' (Entra) | 'local' (username/password).
ALTER TABLE auth_attempts ADD COLUMN IF NOT EXISTS auth_method VARCHAR(40) NOT NULL DEFAULT 'oauth';

-- login_key — the attempted identity for LOCAL sign-in ('local:<username>'), set when
-- the attempt is claimed and never changed, so the per-username lockout counts every
-- attempt even after email is replaced by the account's real address. NULL for Entra.
-- Local attempts are first written with failure_stage = 'pending', then settled.
-- The local-login throttle (lib/local-login.ts) counts failures by ip_address and by
-- login_key.
ALTER TABLE auth_attempts ADD COLUMN IF NOT EXISTS login_key VARCHAR(320);
CREATE INDEX IF NOT EXISTS idx_auth_attempts_login_key_time
  ON auth_attempts (login_key, created_at DESC) WHERE login_key IS NOT NULL;

-- alerts — desktop status change notifications created by background worker
CREATE TABLE IF NOT EXISTS alerts (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace         VARCHAR(100)  NOT NULL,
  alert_type        VARCHAR(50)   NOT NULL,        -- e.g. 'status_error', 'status_warning', 'status_recovered'
  severity          VARCHAR(20)   NOT NULL,         -- 'critical' | 'warning' | 'info'
  desktop_id        VARCHAR(255)  NOT NULL,
  desktop_name      VARCHAR(255)  NOT NULL,
  title             VARCHAR(500)  NOT NULL,
  message           VARCHAR(2000) NOT NULL,
  previous_status   VARCHAR(30),                    -- DesktopStatus value
  current_status    VARCHAR(30),                    -- DesktopStatus value
  dedup_key         VARCHAR(320)  NOT NULL,         -- '{desktop_id}:{alert_type}' for cooldown
  read_by           JSONB NOT NULL DEFAULT '[]',    -- array of email strings
  metadata          JSONB NOT NULL DEFAULT '{}',
  resolved_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),

  CONSTRAINT valid_alert_severity CHECK (severity IN ('critical', 'warning', 'info'))
);

CREATE INDEX IF NOT EXISTS idx_alerts_workspace_created ON alerts (workspace, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_dedup ON alerts (workspace, dedup_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_desktop ON alerts (workspace, desktop_id);
CREATE INDEX IF NOT EXISTS idx_alerts_read_by ON alerts USING GIN (read_by);

-- alert_rules — user-configured alerting rules
CREATE TABLE IF NOT EXISTS alert_rules (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace         VARCHAR(100)  NOT NULL,
  name              VARCHAR(255)  NOT NULL,
  enabled           BOOLEAN       NOT NULL DEFAULT true,
  trigger_statuses  JSONB         NOT NULL DEFAULT '[]',  -- array of DesktopStatus values
  desktop_filter    JSONB         NOT NULL DEFAULT '[]',  -- array of desktop IDs (empty = all)
  severity          VARCHAR(20)   NOT NULL DEFAULT 'warning',
  cooldown_minutes  INT,                                   -- nullable override of default
  created_by        VARCHAR(320)  NOT NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ,

  CONSTRAINT valid_rule_severity CHECK (severity IN ('critical', 'warning', 'info'))
);

CREATE INDEX IF NOT EXISTS idx_alert_rules_workspace ON alert_rules (workspace);
CREATE INDEX IF NOT EXISTS idx_alert_rules_workspace_enabled ON alert_rules (workspace, enabled);
CREATE INDEX IF NOT EXISTS idx_alert_rules_not_deleted ON alert_rules (workspace) WHERE deleted_at IS NULL;

-- raw_api_logs — dev-only debug table capturing verbatim upstream provider
-- responses (AWS SDK, Azure ARM SDK). Gated by RAW_API_LOG.enabled
-- in lib/raw-api-log-limits.ts. Never auto-pruned; TRUNCATE manually to reset.
-- Sensitive: contains credentials/tokens/internal IPs — keep DISABLED in prod.
CREATE TABLE IF NOT EXISTS raw_api_logs (
  id            BIGSERIAL PRIMARY KEY,
  workspace     VARCHAR(100) NOT NULL,
  provider      VARCHAR(30)  NOT NULL,  -- 'aws-workspaces' | 'azure-avd'
  method        VARCHAR(10)  NOT NULL,  -- GET/POST/PUT/DELETE (or SDK verb)
  path          VARCHAR(500) NOT NULL,  -- e.g. "/Farm", "aws.DescribeWorkspaces"
  status_code   INT,                     -- HTTP status (null on thrown errors)
  duration_ms   INT,                     -- upstream round-trip time
  response      JSONB,                   -- full raw response body (capped)
  request_body  JSONB,                   -- optional request body for POST/PUT
  error         TEXT,                    -- null on success
  truncated     BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_raw_api_logs_created_at ON raw_api_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_raw_api_logs_ws_path ON raw_api_logs (workspace, path, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_raw_api_logs_provider ON raw_api_logs (provider, created_at DESC);

-- ============================================================================
-- VDI PROVISIONING (our own Hyper-V control plane) — run against each tenant DB
-- ----------------------------------------------------------------------------
-- We build our own VDI broker on Hyper-V.
-- Desired-state lives here; a persistent Windows broker worker reconciles it
-- to reality via PowerShell Remoting (Kerberos service account).
--
-- SOFT-DELETE NOTE: DB rows are soft-deleted (deleted_at) and recoverable.
-- Disposing the actual Hyper-V VM + differencing disk is a REAL infrastructure
-- action driven by the desktop lifecycle state machine ('deleting'), NOT a SQL
-- DELETE — that is the entire point of non-persistent desktops. Every disposal
-- is audited via user_activity_log. This is a deliberate, scoped exception to
-- the "no hard deletes" rule (it applies to our DB rows + blob storage, which
-- ARE soft-deleted here; it cannot apply to ephemeral guest VMs).
-- ============================================================================

-- hyperv_hosts — managed hypervisor hosts + latest capacity/health snapshot.
-- No credentials stored: PS Remoting uses Windows integrated auth (Kerberos).
CREATE TABLE IF NOT EXISTS hyperv_hosts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace       VARCHAR(100)  NOT NULL,
  cluster_id      VARCHAR(200)  NOT NULL DEFAULT '', -- which cluster this node belongs to (agent self-reported). '' = legacy/standalone. Auto-registered from Get-ClusterNode discovery.
  hostname        VARCHAR(255)  NOT NULL,            -- FQDN used for Invoke-Command
  display_name    VARCHAR(255)  NOT NULL,
  description     VARCHAR(500)  NOT NULL DEFAULT '',
  enabled         BOOLEAN       NOT NULL DEFAULT true,
  max_vms         INT           NOT NULL DEFAULT 50, -- placement cap (mirror provisioning limits)
  vm_storage_path VARCHAR(1024) NOT NULL,            -- where clone VMs + diff disks are created
  template_path   VARCHAR(1024) NOT NULL DEFAULT 'C:\HyperV\Templates',
  status          VARCHAR(20)   NOT NULL DEFAULT 'unknown', -- online | offline | degraded | unknown
  health          JSONB         NOT NULL DEFAULT '{}',      -- { cpu, memMb, diskGb, vmCount, ... }
  last_health_at  TIMESTAMPTZ,
  winrm           JSONB         NOT NULL DEFAULT '{}',      -- non-secret: { port, auth, useSsl }
  created_by      VARCHAR(320)  NOT NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ,
  CONSTRAINT valid_host_status CHECK (status IN ('online','offline','degraded','unknown'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hyperv_hosts_ws_hostname ON hyperv_hosts (workspace, hostname) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_hyperv_hosts_ws_active ON hyperv_hosts (workspace) WHERE deleted_at IS NULL;
-- placement: candidate nodes for a cluster (auto-registered from check-in discovery)
CREATE INDEX IF NOT EXISTS idx_hyperv_hosts_cluster ON hyperv_hosts (workspace, cluster_id) WHERE deleted_at IS NULL;

-- hyperv_cluster_state — the agent's latest pushed cluster snapshot: self-discovered
-- nodes (up/down) + the FULL VM inventory (managed AND unmanaged). One row per
-- workspace (one agent per cluster). Read-only cluster view; NOT authoritative for
-- provisioning (vdi_desktops is). Overwritten each snapshot, so it's always "now".
-- One row PER CLUSTER (not per workspace) so multiple clusters in one workspace
-- don't overwrite each other's snapshot. cluster_id '' = legacy/pre-upgrade agent.
CREATE TABLE IF NOT EXISTS hyperv_cluster_state (
  workspace   VARCHAR(100) NOT NULL,
  cluster_id  VARCHAR(200) NOT NULL DEFAULT '',
  nodes       JSONB        NOT NULL DEFAULT '[]',   -- [{ name, state }]
  vms         JSONB        NOT NULL DEFAULT '[]',   -- [{ vmId, name, state, node }]
  volumes     JSONB        NOT NULL DEFAULT '[]',   -- [{ name, path, freeGB, sizeGB, pctFree }] (CSVs in cluster mode, fixed volumes standalone)
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  -- When `vms` was last OVERWRITTEN by a trustworthy gather (updated_at also moves on
  -- partial reports that keep the old vms). A desktop that settled after this is
  -- "awaiting inventory" (counted as creating), not "missing".
  vms_synced_at TIMESTAMPTZ,
  PRIMARY KEY (workspace, cluster_id)
);
-- MIGRATION (run once per EXISTING tenant DB):
--   ALTER TABLE hyperv_cluster_state ADD COLUMN IF NOT EXISTS vms_synced_at TIMESTAMPTZ;

-- hyperv_clusters — registry of the clusters an agent has reported (one agent per
-- cluster). Upserted on every check-in from the agent's self-derived cluster_id.
-- Powers the pool→cluster picker and the multi-cluster routing key. A workspace
-- can have MANY clusters; each has its own agent + its own wake queue.
CREATE TABLE IF NOT EXISTS hyperv_clusters (
  workspace     VARCHAR(100)  NOT NULL,
  cluster_id    VARCHAR(200)  NOT NULL,   -- agent self-reported (cluster name, or hostname for a standalone host)
  cluster_name  VARCHAR(255)  NOT NULL DEFAULT '',
  node_count    INT           NOT NULL DEFAULT 0,
  -- Admin-configured provisioning guardrails (per cluster). Enforced CONTROL-PLANE side only
  -- (reconciler + manual add) — "suggestive": they PAUSE provisioning and auto-resume, never
  -- destroy. The check-in upsert only SETs cluster_name/node_count/last_seen_at, so these are
  -- never clobbered by an agent heartbeat. storage floor default 1 GB (legacy); memory floor
  -- 0 = OFF (opt-in per cluster so it can't surprise-pause an estate).
  storage_free_floor_gb INT   NOT NULL DEFAULT 1,   -- pause creation if least-free volume < this
  memory_free_floor_mb  INT   NOT NULL DEFAULT 0,   -- pause creation if least-free node RAM < this (0 = off)
  last_seen_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, cluster_id)
);
-- MIGRATION (run once on existing DBs):
--   ALTER TABLE hyperv_clusters
--     ADD COLUMN IF NOT EXISTS storage_free_floor_gb INT NOT NULL DEFAULT 1,
--     ADD COLUMN IF NOT EXISTS memory_free_floor_mb  INT NOT NULL DEFAULT 0;

-- hyperv_domain_clusters — every failover cluster the agent DISCOVERED in the AD domain
-- (Get-Cluster -Domain), managed or not. Distinct from hyperv_clusters (which holds only
-- clusters that have a checked-in AGENT): this is the domain-wide inventory, so the UI can
-- show "here are all your clusters — these N have no agent yet." Refreshed on every reconcile
-- check-in (upsert by name); a cluster that vanishes from AD simply stops being touched
-- (last_seen_at goes stale) rather than being deleted. Read-only registry.
CREATE TABLE IF NOT EXISTS hyperv_domain_clusters (
  workspace     VARCHAR(100)  NOT NULL,
  cluster_name  VARCHAR(255)  NOT NULL,   -- failover cluster CN from Get-Cluster -Domain
  first_seen_at TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace, cluster_name)
);

-- vdi_golden_images — generalized (sysprepped) base VHDX used as the parent
-- disk for differencing clones. Versioned so pools can pin/upgrade.
CREATE TABLE IF NOT EXISTS vdi_golden_images (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace       VARCHAR(100)  NOT NULL,
  name            VARCHAR(255)  NOT NULL,
  description     VARCHAR(500)  NOT NULL DEFAULT '',
  os_type         VARCHAR(50)   NOT NULL DEFAULT 'windows-11', -- windows-11 | windows-10 | windows-server-2022 | ...
  host_id         UUID          REFERENCES hyperv_hosts(id),   -- library host where the base VHDX lives
  base_vhdx_path  VARCHAR(1024) NOT NULL,             -- generalized parent disk (read-only to clones)
  version         INT           NOT NULL DEFAULT 1,   -- bump on re-capture; pools pin a version
  generalized     BOOLEAN       NOT NULL DEFAULT false, -- sysprep /generalize completed
  fslogix_baked   BOOLEAN       NOT NULL DEFAULT false, -- FSLogix agent installed in image
  agent_baked     BOOLEAN       NOT NULL DEFAULT false, -- our streaming/RDP agent installed
  prep_status     VARCHAR(20)   NOT NULL DEFAULT 'draft', -- draft | generalizing | ready | error
  source_vm_name  VARCHAR(255),                       -- VM the image was captured from
  spec_defaults   JSONB         NOT NULL DEFAULT '{}', -- { cpu, memoryMb, generation, vhdSizeGb }
  error_message   VARCHAR(2000),
  created_by      VARCHAR(320)  NOT NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ,
  CONSTRAINT valid_image_prep_status CHECK (prep_status IN ('draft','generalizing','ready','error'))
);
CREATE INDEX IF NOT EXISTS idx_vdi_images_ws_active ON vdi_golden_images (workspace) WHERE deleted_at IS NULL;

-- vdi_golden_image_replicas — per-cluster physical copies of a golden VHDX.
-- CSV/cluster storage is CLUSTER-LOCAL: cluster 2's nodes can't see the base image on
-- cluster 1's CSV, so a golden must be replicated onto each cluster's own shared storage.
-- This maps one LOGICAL golden (vdi_golden_images) to its per-cluster physical path. The
-- clone spec (claimNextJob) resolves the path by the POOL's cluster_id; when no replica
-- exists it falls back to vdi_golden_images.base_vhdx_path — i.e. the HOME/single-cluster
-- case keeps working unchanged, and a new cluster just needs one replica row registered.
-- Only a 'ready' replica is ever cloned from (a mid-copy path would clone a torn disk).
CREATE TABLE IF NOT EXISTS vdi_golden_image_replicas (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace        VARCHAR(100)  NOT NULL,
  golden_image_id  UUID          NOT NULL REFERENCES vdi_golden_images(id),
  cluster_id       VARCHAR(200)  NOT NULL,             -- which cluster this physical copy lives on
  base_vhdx_path   VARCHAR(1024) NOT NULL,             -- the replicated parent disk on THIS cluster's CSV
  status           VARCHAR(20)   NOT NULL DEFAULT 'ready', -- pending | replicating | ready | error
  notes            VARCHAR(500)  NOT NULL DEFAULT '',
  created_by       VARCHAR(320),
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at       TIMESTAMPTZ,
  CONSTRAINT valid_replica_status CHECK (status IN ('pending','replicating','ready','error'))
);
-- One live replica per (image, cluster). Also the exact lookup the clone spec does.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vdi_image_replicas ON vdi_golden_image_replicas (workspace, golden_image_id, cluster_id) WHERE deleted_at IS NULL;

-- vdi_domain_join_accounts — service account used for offline domain join
-- (djoin /provision). Secret encrypted at rest, NEVER returned to any client.
CREATE TABLE IF NOT EXISTS vdi_domain_join_accounts (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace        VARCHAR(100)  NOT NULL,
  name             VARCHAR(255)  NOT NULL,
  domain           VARCHAR(255)  NOT NULL,           -- AD domain FQDN
  default_ou       VARCHAR(1024),                    -- distinguishedName of target OU (COMPUTER objects — djoin)
  user_ou          VARCHAR(1024),                    -- distinguishedName of the OU new VDI USER objects are created in
  group_ou         VARCHAR(1024),                    -- distinguishedName of the OU pool GRANT GROUPS are created in
  account_upn      VARCHAR(320)  NOT NULL,           -- account that can create computer objects
  secret_encrypted VARCHAR(1024) NOT NULL,           -- encrypted secret (server-side only)
  created_by       VARCHAR(320)  NOT NULL,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_vdi_djoin_ws_active ON vdi_domain_join_accounts (workspace) WHERE deleted_at IS NULL;

-- vdi_pools — declarative desired-state for a pool of desktops.
CREATE TABLE IF NOT EXISTS vdi_pools (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace              VARCHAR(100)  NOT NULL,
  name                   VARCHAR(255)  NOT NULL,
  description            VARCHAR(500)  NOT NULL DEFAULT '',
  assignment_model       VARCHAR(20)   NOT NULL DEFAULT 'pooled', -- pooled (non-persistent) | personal (persistent 1:1)
  -- NULLABLE. A Proxmox pool clones off a TEMPLATE (proxmox_template_vmid + node) instead of a
  -- golden image, and createPool deliberately leaves this NULL for those. This said NOT NULL
  -- while the live DBs had already been migrated to nullable — so a DB built from this file
  -- rejected every Proxmox pool create. Corrected 2026-07-28.
  golden_image_id        UUID          REFERENCES vdi_golden_images(id),
  image_version          INT           NOT NULL DEFAULT 1,        -- pinned image version
  domain_join_account_id UUID          REFERENCES vdi_domain_join_accounts(id),
  -- The domain USERS AUTHENTICATE AGAINST when they sign in to a desktop from this pool
  -- (NetBIOS short name, e.g. 'CORP'). Sent to the client with every lease and applied as
  -- DOMAIN\user — never typed, never editable by the user.
  --
  -- SEPARATE FROM domain_join_account_id ON PURPOSE. That account answers "who creates the
  -- computer object when we clone", and needs credentials + an OU. This answers "what
  -- authority does the logon go to", and needs nothing but a name. A pool can legitimately
  -- have the second without the first — a template that was ALREADY domain-joined, or VMs
  -- joined by some other process — and demanding a full join account (with a stored AD
  -- secret) just to learn a domain name would be the wrong trade.
  --
  -- Resolution order at lease time (see broker.loadPool):
  --   sign_in_domain  →  the join account's domain  →  NULL = workgroup (client uses '.')
  sign_in_domain         VARCHAR(255),
  -- How pool CLIENTS route the session (returned with every lease; native clients only —
  -- the browser can't open raw TCP and always relays regardless):
  --   auto        = probe the desktop's IP; dial direct when reachable AND the RDP cert
  --                 names that exact desktop (CN identity check), else fall back to relay.
  --   relay-only  = never probe; always tunnel via the DMZ relay. POLICY, not enforcement:
  --                 a LAN user can still reach 3389 unless the network blocks it.
  --   direct-only = LAN dial with no relay fallback (on-prem estates).
  connect_mode           VARCHAR(40)   NOT NULL DEFAULT 'auto',
  ou_override            VARCHAR(1024),
  grant_group_name       VARCHAR(256),                            -- sAMAccountName of this pool's AD grant group (set when the create_ad_group job is enqueued)
  grant_group_dn         VARCHAR(1024),                           -- distinguishedName of that group, stamped by the create_ad_group job result. A one-time GPO maps it to the pool desktops' local "Remote Desktop Users"; membership = RDP logon. Adding a user to this pool adds them to this group.
  -- naming_pattern was RETIRED 2026-07-28, with max_size. VM names are now generated from
  -- ONE fixed convention (VDI_VM_NAME_PREFIX + a short random code) — nothing reads a
  -- per-pool pattern and no UI offers one. The scheme it replaced supported a sequential
  -- {n:03} counter that REISSUED a retired desktop's name to the next clone, which is how a
  -- failed clone ended up stamped with a live VM's id and IP. See reconciler.ts.
  min_ready              INT           NOT NULL DEFAULT 1,        -- LEGACY, unread: nothing decides on this any more. Kept so existing rows keep their value.
  -- The pool's ONE size. The reconciler converges occupancy -> target_size, chunked + floor-gated.
  -- 0 = provision nothing, and that is the DEFAULT: a new pool clones only once an admin sets a
  -- target. max_size was RETIRED 2026-07-28 — two size numbers meant a pool could be under one and
  -- over the other, and every call site had to pick which one it believed.
  target_size            INT           NOT NULL DEFAULT 0,
  cluster_id             VARCHAR(200),                           -- which cluster provisions this pool (self-reported by the agent; NULL = legacy/any). Multi-cluster routing key.
  vlan_id                INT           NOT NULL DEFAULT 0,        -- 802.1Q access VLAN for clones (0 = untagged / switch default)
  vm_spec                JSONB         NOT NULL DEFAULT '{}',     -- { cpu, memoryMb, generation, vhdSizeGb }
  profile_config         JSONB         NOT NULL DEFAULT '{}',     -- { fslogix: { enabled, vhdLocations[], sizeMb, ... } }
  placement              JSONB         NOT NULL DEFAULT '{}',     -- { strategy: 'spread'|'pack', allowedHostIds: [] }
  enabled                BOOLEAN       NOT NULL DEFAULT true,
  created_by             VARCHAR(320)  NOT NULL,
  -- Proxmox template pools: clone source is a template VM (vmid on a node) rather than a
  -- golden image. Set together; NULL vmid = a Hyper-V golden pool. These existed in the live
  -- DBs (added by migration) but were never added to this file — createPool INSERTs them, so
  -- a DB built from def.sql alone failed every pool create. Corrected 2026-07-28.
  proxmox_template_vmid  INT,                                     -- template/VM id to clone from
  proxmox_node           VARCHAR(100)  NOT NULL DEFAULT '',       -- node the template lives on
  proxmox_full           BOOLEAN       NOT NULL DEFAULT true,     -- full clone (false = linked, needs a real template)
  -- HPE VM Essentials / Morpheus pools: NOT NULL = a Morpheus pool (exactly one of
  -- golden_image_id | proxmox_template_vmid | morpheus_config is set). The provision
  -- context the morpheus-agent needs for POST /api/instances, IDs from `morpheus-agent --discover`:
  -- { zoneId, siteId, layoutId, planId, imageId, networkId, datastoreId, storageTypeId|null,
  --   rootVolumeGb, resourcePoolId|null, uefi, secureBoot, tpm }
  morpheus_config        JSONB,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at             TIMESTAMPTZ,
  CONSTRAINT valid_pool_assignment_model CHECK (assignment_model IN ('pooled','personal')),
  CONSTRAINT valid_pool_connect_mode CHECK (connect_mode IN ('auto','relay-only','direct-only'))
);
CREATE INDEX IF NOT EXISTS idx_vdi_pools_ws_active ON vdi_pools (workspace) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_vdi_pools_ws_enabled ON vdi_pools (workspace, enabled) WHERE deleted_at IS NULL;
-- MIGRATION (run once on existing DBs) — both columns retired 2026-07-28. Until these run,
-- naming_pattern is NOT NULL with no default and createPool no longer supplies it, so EVERY
-- pool create fails with a not-null violation. IRREVERSIBLE: the stored values go with the
-- columns. If you want them kept for now, run
--   ALTER TABLE vdi_pools ALTER COLUMN naming_pattern DROP NOT NULL;
-- instead, which unblocks writes and leaves the data in place.
--   ALTER TABLE vdi_pools DROP COLUMN IF EXISTS naming_pattern;
--   ALTER TABLE vdi_pools DROP COLUMN IF EXISTS max_size;
-- MIGRATION (run once on existing DBs) — connect_mode added 2026-08-04 (pool auto-routing):
--   ALTER TABLE vdi_pools ADD COLUMN IF NOT EXISTS connect_mode VARCHAR(40) NOT NULL DEFAULT 'auto';
--   ALTER TABLE vdi_pools DROP CONSTRAINT IF EXISTS valid_pool_connect_mode;
--   ALTER TABLE vdi_pools ADD CONSTRAINT valid_pool_connect_mode CHECK (connect_mode IN ('auto','relay-only','direct-only'));
-- MIGRATION (run once on existing DBs) — Morpheus / HPE VM Essentials pools added 2026-12-21:
--   ALTER TABLE vdi_pools ADD COLUMN IF NOT EXISTS morpheus_config JSONB NULL;

-- vdi_pool_members — entitlement: which users may claim a desktop from which pool.
--
-- IDENTITY = os_username, the WINDOWS sign-in name (sAMAccountName), lowercased. NOT
-- the app's OAuth email: that only authenticates API callers and has NO mapping to the
-- account a user signs into a desktop with. The check runs at connect time, against the
-- username typed on the connect form (see ensureManagedAssignment in broker.ts).
--
-- user_email is the pre-2026-07-25 identity, kept nullable so a rollback still works.
-- It is NO LONGER WRITTEN OR READ — drop it once you're happy (see migration below).
CREATE TABLE IF NOT EXISTS vdi_pool_members (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace   VARCHAR(100)  NOT NULL,
  pool_id     UUID          NOT NULL REFERENCES vdi_pools(id),
  os_username VARCHAR(64)   NOT NULL,            -- bare sAMAccountName, stored lowercased
  user_email  VARCHAR(320),                      -- LEGACY, unused; drop after verifying
  created_by  VARCHAR(320)  NOT NULL,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ
);
-- one ACTIVE membership per (pool,user); partial so re-adding after removal is allowed.
-- NOTE the _osuser suffix: the old uq_vdi_pool_members / idx_vdi_pool_members_user were
-- built on user_email, and CREATE ... IF NOT EXISTS matches on NAME — reusing those names
-- would silently leave uniqueness enforced on the email instead of the username.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vdi_pool_members_osuser ON vdi_pool_members (workspace, pool_id, os_username) WHERE deleted_at IS NULL;
-- list a pool's members
CREATE INDEX IF NOT EXISTS idx_vdi_pool_members_pool ON vdi_pool_members (workspace, pool_id) WHERE deleted_at IS NULL;
-- entitlement check / list a user's pools
CREATE INDEX IF NOT EXISTS idx_vdi_pool_members_osuser ON vdi_pool_members (workspace, os_username) WHERE deleted_at IS NULL;

-- MIGRATION 2026-07-25 (run per TENANT DB, with the deploy):
--   ALTER TABLE vdi_pool_members ADD COLUMN IF NOT EXISTS os_username VARCHAR(64);
--   UPDATE vdi_pool_members
--      SET os_username = lower(CASE WHEN strpos(user_email, chr(92)) > 0
--                                   THEN split_part(split_part(user_email, '@', 1), chr(92), 2)
--                                   ELSE split_part(user_email, '@', 1) END)
--    WHERE os_username IS NULL;
--   ALTER TABLE vdi_pool_members ALTER COLUMN user_email  DROP NOT NULL;
--   ALTER TABLE vdi_pool_members ALTER COLUMN os_username SET NOT NULL;
--   + the two _osuser indexes above.
-- Later, once verified: DROP INDEX uq_vdi_pool_members, idx_vdi_pool_members_user;
--                       ALTER TABLE vdi_pool_members DROP COLUMN user_email;

-- vdi_pool_user_mfa — TOTP authenticator secrets for POOL users on shared appliances.
--
-- WHY: IGEL thin clients authenticate with ONE fleet-wide device token, so the typed
-- Windows username is the entitlement identity with no proof of the person behind it.
-- A TOTP code bound to (workspace, os_username) supplies that proof at lease time.
--
-- Self-enrollment on first lease (TOFU — decided 2026-08-04): enrollment is offered
-- ONLY to usernames already entitled to the pool being leased; the first valid code
-- flips totp_enabled. A squatted enrollment does NOT grant desktop access (the AD
-- password still gates the Windows sign-in) — admin recovery = soft-delete the row,
-- the user re-enrolls on their next lease.
CREATE TABLE IF NOT EXISTS vdi_pool_user_mfa (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace           VARCHAR(100)  NOT NULL,
  os_username         VARCHAR(64)   NOT NULL,       -- bare sAMAccountName, lowercased (matches vdi_pool_members)
  totp_secret_enc     VARCHAR(2048) NOT NULL,       -- encrypted via lib/mfa-crypto, never plaintext
  totp_enabled        BOOLEAN       NOT NULL DEFAULT FALSE,  -- FALSE = secret issued, awaiting first valid code
  attempt_count       INTEGER       NOT NULL DEFAULT 0,
  attempts_reset_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  last_totp_step      BIGINT        NOT NULL DEFAULT 0,      -- replay guard: accepted steps strictly advance
  challenge_passed_at TIMESTAMPTZ,                           -- freshness marker consumed by the mint route
  enrolled_via        VARCHAR(320),                          -- caller identity that issued the enrollment (audit)
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at          TIMESTAMPTZ                            -- soft delete = admin MFA reset
);
-- one ACTIVE enrollment per (workspace,user); doubles as the lookup index. Partial so an
-- admin reset (soft delete) lets the user re-enroll cleanly.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vdi_pool_user_mfa ON vdi_pool_user_mfa (workspace, os_username) WHERE deleted_at IS NULL;

-- vdi_ad_users — a lightweight record of AD users provisioned through the control plane.
-- Powers the Users admin page + the disable action. Holds NO password (the admin supplies
-- a one-time password at create and the account is "must change at next logon", so no
-- secret is ever stored here). The user's UPN doubles as the broker entitlement identity
-- (vdi_pool_members.user_email). Soft-deleted (deleted_at) — disable is 'status', not a row delete.
CREATE TABLE IF NOT EXISTS vdi_ad_users (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace    VARCHAR(100)  NOT NULL,
  sam          VARCHAR(64)   NOT NULL,             -- sAMAccountName (login)
  upn          VARCHAR(320)  NOT NULL,             -- user@domain — also the broker entitlement email (lowercased)
  display_name VARCHAR(128)  NOT NULL,             -- becomes the AD CN
  user_dn      VARCHAR(1024),                      -- distinguishedName, stamped by the create_ad_user job result
  -- status reflects OUR LAST ACTION's outcome, NOT live AD state (we never read AD
  -- back / reconcile). provisioning = create job in flight; provisioned = our create
  -- succeeded; disabled = we last fired a disable; error = our last job failed.
  status       VARCHAR(20)   NOT NULL DEFAULT 'provisioning', -- provisioning | provisioned | disabled | error
  error_message VARCHAR(2000),
  created_by   VARCHAR(320)  NOT NULL,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at   TIMESTAMPTZ,
  CONSTRAINT valid_ad_user_status CHECK (status IN ('provisioning','provisioned','disabled','error'))
);
-- one ACTIVE user per sAMAccountName per tenant
CREATE UNIQUE INDEX IF NOT EXISTS uq_vdi_ad_users_sam ON vdi_ad_users (workspace, sam) WHERE deleted_at IS NULL;
-- list a workspace's users
CREATE INDEX IF NOT EXISTS idx_vdi_ad_users_ws ON vdi_ad_users (workspace) WHERE deleted_at IS NULL;

-- vdi_desktops — one row per provisioned VM instance + its lifecycle state.
CREATE TABLE IF NOT EXISTS vdi_desktops (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace           VARCHAR(100)  NOT NULL,
  pool_id             UUID          NOT NULL REFERENCES vdi_pools(id),
  cluster_id          VARCHAR(200),                   -- which cluster this desktop lives on (stamped from its pool at create). Lets delete/power route to the right agent without a join.
  host_id             UUID          REFERENCES hyperv_hosts(id),
  vm_id               VARCHAR(64),                    -- Hyper-V VM GUID (null until cloned)
  vm_name             VARCHAR(255)  NOT NULL,         -- system-generated FRIENDLY LABEL (VDI_VM_NAME_PREFIX + random code). NOT an identity — vm_id (the Hyper-V GUID) is.
  lifecycle_state     VARCHAR(20)   NOT NULL DEFAULT 'pending',
  image_version       INT           NOT NULL,         -- version this desktop was built from (detect stale)
  diff_disk_path      VARCHAR(1024),                  -- differencing VHDX (child of golden parent)
  ip_address          VARCHAR(45),
  assigned_user_email VARCHAR(320),                   -- current lease holder (OAuth identity — the API CALLER, and the reconnect/quota key)
  -- The WINDOWS account the lease was taken for — the real identity of the person on the
  -- desktop. Pool entitlement is granted to this name, it is what signs in to Windows, and it is
  -- what the guest probe reports back. The OAuth email above only authenticates the API call and
  -- has no relationship to AD, so it is the wrong thing to show anywhere a human reads "who is
  -- on this desktop". Stamped at claim from the same value the entitlement check used.
  assigned_os_username VARCHAR(255),
  assigned_at         TIMESTAMPTZ,
  lease_expires_at    TIMESTAMPTZ,
  -- Did the lease holder actually SIGN IN? Stamped once, the first time the guest probe sees a
  -- Windows session on a leased desktop. This one column splits the two lease outcomes, which
  -- have opposite correct endings:
  --   NULL     = leased but never used. The box is still PRISTINE, so it goes straight back to
  --              'available' when the lease lapses. Deleting it would burn a whole clone cycle
  --              to rebuild something byte-identical to what we already have.
  --   NOT NULL = leased AND used. Someone's profile/session is on it, so it is DELETED and
  --              re-cloned when the lease ends. A used box is never handed to the next user.
  -- Cleared on every new lease (see broker claim), so it always describes the CURRENT lease.
  login_confirmed_at  TIMESTAMPTZ,
  last_user_email     VARCHAR(320),                   -- sticky reconnect hint for pooled
  last_seen_at        TIMESTAMPTZ,                    -- last heartbeat/health from the guest
  error_message       VARCHAR(2000),
  provider_data       JSONB         NOT NULL DEFAULT '{}',

  -- ── GUEST TRUTH (session prober) ────────────────────────────────────────────────────────
  -- What `quser` reports from INSIDE the VM. The authority on whether a desktop is in use:
  -- the broker refuses to lease a box these say someone is signed into, and the recycle sweep
  -- deletes one that has been disconnected + idle past the resume window. NOT display-only.
  -- The first three existed in the live DB for months but were never recorded here; added to
  -- this file 2026-07-28 along with session_idle_minutes.
  logged_on_user       VARCHAR(320),   -- OS username signed in, NULL = nobody (or not probed)
  session_state        VARCHAR(40),    -- Active | Disc | none | unknown
  session_idle_minutes INT,            -- idle minutes; on a 'Disc' session = time-since-disconnect. NULL = unknown (never 0)
  session_checked_at   TIMESTAMPTZ,    -- when the probe ran; a STALE probe is ignored by every rule

  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at          TIMESTAMPTZ,
  CONSTRAINT valid_desktop_state CHECK (lifecycle_state IN (
    'pending','cloning','specializing','joining','preparing',
    'available','assigned','draining','recycling','deleting','error','maintenance'
  ))
);
-- list members of a pool
CREATE INDEX IF NOT EXISTS idx_vdi_desktops_pool ON vdi_desktops (workspace, pool_id) WHERE deleted_at IS NULL;
-- reconcile: count desktops by state per pool (aggregate, no N+1)
CREATE INDEX IF NOT EXISTS idx_vdi_desktops_pool_state ON vdi_desktops (workspace, pool_id, lifecycle_state) WHERE deleted_at IS NULL;
-- claim a free desktop fast (target of FOR UPDATE SKIP LOCKED)
CREATE INDEX IF NOT EXISTS idx_vdi_desktops_available ON vdi_desktops (workspace, pool_id, created_at) WHERE lifecycle_state = 'available' AND deleted_at IS NULL;
-- reconnect: find a user's current desktop
CREATE INDEX IF NOT EXISTS idx_vdi_desktops_assigned_user ON vdi_desktops (workspace, assigned_user_email) WHERE assigned_user_email IS NOT NULL AND deleted_at IS NULL;
-- LEASED desktops, stalest probe first. Serves all three readers of a live lease: the prober's
-- work list (pickStaleSessions, NULLS FIRST = never checked, so a brand-new lease is probed
-- next), and both lease sweeps. Partial on lifecycle_state = 'assigned' because that is the
-- only state any of them care about — an unleased desktop is not probed and not swept.
-- REPLACED 2026-07-31: idx_vdi_desktops_session_stale (…IN ('available','assigned')) and
-- idx_vdi_desktops_guest_truth (partial on logged_on_user IS NOT NULL). The first indexed
-- unleased boxes we no longer probe; the second could not serve the recycle sweep once
-- "signed off" (logged_on_user IS NULL) became one of its triggers.
CREATE INDEX IF NOT EXISTS idx_vdi_desktops_leased_stale ON vdi_desktops (workspace, cluster_id, session_checked_at) WHERE deleted_at IS NULL AND lifecycle_state = 'assigned';
-- one logical row per live VM.
-- NOTE: host_id is NULL for providers that don't place per-host (Proxmox), and NULLs are
-- DISTINCT in a unique index, so this one never fires for them — hence the cluster-scoped
-- index below, which is the one that actually enforces "one row per VM" in practice.
-- vm_id is a DERIVED attribute, never an identity: a Proxmox VMID is recycled onto a new
-- guest the moment it is freed, so two rows briefly disagreeing about an id is a NORMAL,
-- self-correcting state that the snapshot sync fixes by NAME on the next check-in. It used
-- to be UNIQUE here (uq_vdi_desktops_vm / uq_vdi_desktops_cluster_vm), which turned that
-- into a hard constraint violation mid-write: completeJob had already marked the job
-- 'succeeded' when the desktop stamp threw, and since it only acts on a 'running' job every
-- retry was a silent no-op — stranding the desktop in 'cloning' forever. Identity is
-- enforced by NAME (uq_vdi_desktops_ws_name / uq_vdi_desktops_pool_name below).
-- MIGRATION on an existing DB: DROP INDEX uq_vdi_desktops_vm, uq_vdi_desktops_cluster_vm;
CREATE INDEX IF NOT EXISTS idx_vdi_desktops_vm ON vdi_desktops (host_id, vm_id) WHERE vm_id IS NOT NULL AND deleted_at IS NULL;
-- Provider-agnostic "one live row per VM per cluster". This was created directly against
-- the live DB and was MISSING from this file until 2026-07-25 — recorded here now.
-- CAUTION for anything that writes cluster_id: while cluster_id is NULL a row is invisible
-- to this index (NULLs distinct), so legacy NULL-cluster rows can hold duplicate vm_ids.
-- Backfilling cluster_id on them collides — see the collision guard in the agent check-in
-- (app/api/internal/vdi/checkin/route.ts).
-- Lookup only, deliberately NOT unique (see the note above).
CREATE INDEX IF NOT EXISTS idx_vdi_desktops_cluster_vm ON vdi_desktops (workspace, cluster_id, vm_id) WHERE vm_id IS NOT NULL AND deleted_at IS NULL;
-- reconciler: at most one LIVE desktop per (pool, name) — the ON CONFLICT target
-- that makes concurrent reconcile ticks unable to double-create the same slot
CREATE UNIQUE INDEX IF NOT EXISTS uq_vdi_desktops_pool_name ON vdi_desktops (workspace, pool_id, vm_name) WHERE deleted_at IS NULL;
-- vm_name doubles as the AD computer account (domain-global unique) — enforce WORKSPACE-WIDE
-- name uniqueness so two pools can never mint the same name (a domain-join collision). The
-- ARK-{r:5} random scheme relies on this as its collision backstop: a dup random name just
-- skips via ON CONFLICT DO NOTHING and refills next reconcile tick.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vdi_desktops_ws_name ON vdi_desktops (workspace, vm_name) WHERE deleted_at IS NULL;
-- Cross-workspace clone-name guard (linked guest workspaces share a cluster): materializeDesktops
-- skips a name live in ANY workspace — needs a vm_name-leading index.
CREATE INDEX IF NOT EXISTS idx_vdi_desktops_name_live ON vdi_desktops (vm_name) WHERE deleted_at IS NULL;

-- vdi_provisioning_jobs — durable async work queue + audit for the broker.
-- Azure Service Bus carries the trigger; this table is the source of truth and
-- the idempotency guard. Append-only (pruned by retention, not soft-deleted).
CREATE TABLE IF NOT EXISTS vdi_provisioning_jobs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace        VARCHAR(100)  NOT NULL,
  job_type         VARCHAR(40)   NOT NULL, -- pool_reconcile | create_desktop | recycle_desktop | delete_desktop | delete_vm | domain_join | prepare_image | repair | start_vm | stop_vm | force_stop_vm | restart_vm | refresh_state (internal, hidden from Activity) | create_ad_user | disable_ad_user | create_ad_group | add_ad_group_member | remove_ad_group_member | reap_orphans (RETIRED — never enqueued; the sweep destroyed VMs inferred to be debris from the ABSENCE of a DB row. Kept in the CHECK only so historical rows stay valid)
  cluster_id       VARCHAR(200),           -- which cluster's agent runs this job (NULL = any/legacy). claimNextJob filters on it so agents never steal cross-cluster jobs.
  pool_id          UUID          REFERENCES vdi_pools(id),
  desktop_id       UUID          REFERENCES vdi_desktops(id),
  host_id          UUID          REFERENCES hyperv_hosts(id),
  state            VARCHAR(20)   NOT NULL DEFAULT 'queued', -- queued | running | succeeded | failed | canceled | expired (dead-lettered: sat queued past VDI_JOB_STALE_MINUTES with no agent pickup)
  idempotency_key  VARCHAR(255)  NOT NULL,                  -- dedupe concurrent reconcile actions
  attempts         INT           NOT NULL DEFAULT 0,
  max_attempts     INT           NOT NULL DEFAULT 3,
  priority         INT           NOT NULL DEFAULT 0, -- higher = claimed first; admin commands jump ahead of slow clones
  payload          JSONB         NOT NULL DEFAULT '{}',
  result           JSONB         NOT NULL DEFAULT '{}',
  last_error       VARCHAR(2000),
  scheduled_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  started_at       TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT valid_job_type CHECK (job_type IN ('pool_reconcile','create_desktop','recycle_desktop','delete_desktop','delete_vm','domain_join','prepare_image','repair','start_vm','stop_vm','force_stop_vm','restart_vm','refresh_state','create_ad_user','disable_ad_user','create_ad_group','add_ad_group_member','remove_ad_group_member','reap_orphans','replicate_golden')),
  CONSTRAINT valid_job_state CHECK (state IN ('queued','running','succeeded','failed','canceled','expired'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_vdi_jobs_idem ON vdi_provisioning_jobs (workspace, idempotency_key);
-- Claim index: workspace + priority (DESC) + scheduled_at, partial to the live states.
-- Backs the priority-aware claim (admin commands first) + the visibility-timeout reclaim.
CREATE INDEX IF NOT EXISTS idx_vdi_jobs_queue ON vdi_provisioning_jobs (workspace, priority DESC, scheduled_at) WHERE state IN ('queued','running');
CREATE INDEX IF NOT EXISTS idx_vdi_jobs_ws_pool ON vdi_provisioning_jobs (workspace, pool_id, created_at DESC);
-- "Does this desktop still have a job driving it?" — backs the `busy` flag on the desktop
-- list, the `stalled` count on the pool cards, and healOrphanedInflight's NOT EXISTS probe.
-- All three look up BY DESKTOP, which no index above covers.
CREATE INDEX IF NOT EXISTS idx_vdi_jobs_ws_desktop ON vdi_provisioning_jobs (workspace, desktop_id) WHERE desktop_id IS NOT NULL;

-- ============================================================================
-- CONTACT REQUESTS (SYSTEM db) — public marketing form on the homepage.
--
-- Not workspace-scoped: a submission arrives before the sender has an account,
-- so there is no tenant to attribute it to. Nothing here is ever hard-deleted —
-- deleted_at marks a dismissed/spam row so it stays recoverable.
-- ============================================================================
CREATE TABLE IF NOT EXISTS contact_requests (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  name              VARCHAR(255)  NOT NULL,
  email             VARCHAR(320)  NOT NULL,
  company           VARCHAR(255),
  current_platform  VARCHAR(100),                        -- CONTACT_PLATFORMS allow-list (lib/contact-limits.ts)
  seat_band         VARCHAR(50),                         -- CONTACT_SEAT_BANDS allow-list
  message           VARCHAR(4000) NOT NULL,
  source            VARCHAR(100)  NOT NULL DEFAULT 'homepage',
  status            VARCHAR(50)   NOT NULL DEFAULT 'new', -- new | contacted | qualified | closed | spam
  meta              JSONB         NOT NULL DEFAULT '{}',  -- ip, userAgent, referer
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ                           -- soft delete only
);
-- Inbox view: newest first, live rows only.
CREATE INDEX IF NOT EXISTS idx_contact_requests_created
  ON contact_requests (created_at DESC) WHERE deleted_at IS NULL;
-- "Has this person written in before?" — case-insensitive lookup by sender.
CREATE INDEX IF NOT EXISTS idx_contact_requests_email
  ON contact_requests (lower(email)) WHERE deleted_at IS NULL;
-- Triage queue: unworked rows, newest first.
CREATE INDEX IF NOT EXISTS idx_contact_requests_status
  ON contact_requests (status, created_at DESC) WHERE deleted_at IS NULL;
