/**
 * Pure validation utilities — safe to import from both client and server.
 *
 * All user input MUST be validated through these functions.
 * dostuff.ts re-exports everything from here so server-side code
 * can keep importing from '@/app/api/auth/dostuff'.
 */

// Plain const object, no server-side code — safe for the client half of this module.
import { DESKTOP_TOKEN_LIMITS } from '@/lib/desktop-token-limits';
import { LOCAL_LOGIN_LIMITS } from '@/lib/local-login-limits';
import { MORPHEUS_POOL_LIMITS } from '@/lib/morpheus-limits';
import type { MorpheusPoolConfig } from '@/lib/providers/morpheus/morpheus-config';

// ============================================================================
// Field & size limits
// ============================================================================

export const FIELD_LIMITS = {
  host: 512,
  username: 255,
  password: 255,
  name: 255,
  email: 320,
  phone: 30,
  description: 2000,
  tag: 100,
  postalCode: 20,
  filenameTemplate: 512,
} as const;

export const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB
export const MAX_BATCH_UPLOAD_FILES = 20;
export const MAX_PDF_FEATURE_SIZE = 10 * 1024 * 1024; // 10 MB
export const MAX_PDF_FEATURE_SIZE_MB = 10;
export const MAX_EMAIL_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10 MB
export const MAX_EMAIL_ATTACHMENT_SIZE_MB = 10;

export const ALLOWED_UPLOAD_MIME_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'text/plain',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
] as const;

export const ALLOWED_UPLOAD_EXTENSIONS = [
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.txt', '.csv', '.xlsx', '.xls',
] as const;

export const FILE_INPUT_ACCEPT = ALLOWED_UPLOAD_EXTENSIONS.join(',');

export const EXTRACTION_LIMITS = {
  maxFields: 50,
  maxFieldNameLength: 100,
} as const;

export const SIGNATURE_LIMITS = {
  maxSignatures: 10,
  maxImageSize: 2 * 1024 * 1024, // 2 MB
} as const;

export const PDF_OPERATION_LIMITS = {
  maxPages: 500,
  maxMergeFiles: 20,
} as const;

/** Generic AI models available across all plans */
export const GENERIC_MODELS = ['gpt-4o', 'gpt-4o-mini'] as const;

export function isGenericModel(model: string): boolean {
  return (GENERIC_MODELS as readonly string[]).includes(model);
}

// ============================================================================
// Workspace limits (admin)
// ============================================================================

export const WORKSPACE_LIMITS = {
  maxNameLength: 100,
  maxMembers: 500,
  maxInvitesPerBatch: 10,
  // Caps BOTH the switcher list and workspace creation, so an admin's workspaces never
  // silently drop off the list.
  maxWorkspacesPerUser: 10,
} as const;

// ============================================================================
// Relay endpoints (workspace DMZ relays) — configurable limits + validators
// ============================================================================

export const RELAY_LIMITS = {
  maxEndpoints: 20, // per workspace
  labelMaxLength: 120,
  urlMaxLength: 512,
  regionMaxLength: 60,
  priorityMin: 0,
  priorityMax: 100000,
} as const;

/**
 * Validate a relay wss:// base URL. Must be wss:// and host-only (no path/query/
 * fragment — the server appends the endpoint path itself). Rejects anything else
 * so an admin can't point the workspace at a non-TLS or malformed relay.
 */
export function validateWssBaseUrl(value: string): ValidationResult {
  const cleaned = sanitizeInput(value);
  if (!cleaned) return { valid: false, error: "Relay URL is required" };
  if (cleaned.length > RELAY_LIMITS.urlMaxLength) {
    return { valid: false, error: `Relay URL must be at most ${RELAY_LIMITS.urlMaxLength} characters` };
  }
  let u: URL;
  try {
    u = new URL(cleaned);
  } catch {
    return { valid: false, error: "Relay URL is not a valid URL" };
  }
  if (u.protocol !== "wss:") {
    return { valid: false, error: "Relay URL must start with wss://" };
  }
  if (!u.hostname) {
    return { valid: false, error: "Relay URL must include a host" };
  }
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) {
    return { valid: false, error: "Relay URL must be a base host only, e.g. wss://relay.example.com" };
  }
  return { valid: true };
}

/**
 * Validate a full wss:// endpoint URL (a PATH is allowed — used for the browser
 * Guacamole / WASM-bridge URLs, e.g. wss://relay.example.com/guac). Must be wss://
 * with a host.
 */
export function validateWssUrl(value: string, label: string): ValidationResult {
  const cleaned = sanitizeInput(value);
  if (!cleaned) return { valid: false, error: `${label} is required` };
  if (cleaned.length > RELAY_LIMITS.urlMaxLength) {
    return { valid: false, error: `${label} must be at most ${RELAY_LIMITS.urlMaxLength} characters` };
  }
  let u: URL;
  try {
    u = new URL(cleaned);
  } catch {
    return { valid: false, error: `${label} is not a valid URL` };
  }
  if (u.protocol !== "wss:") return { valid: false, error: `${label} must start with wss://` };
  if (!u.hostname) return { valid: false, error: `${label} must include a host` };
  return { valid: true };
}

// ============================================================================
// Validation result type
// ============================================================================

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

// ============================================================================
// PDF helpers
// ============================================================================

export function isPdfWithinFeatureLimit(fileSize: number): boolean {
  return fileSize <= MAX_PDF_FEATURE_SIZE;
}

export function getPdfSizeError(fileSize: number): string | null {
  if (fileSize > MAX_PDF_FEATURE_SIZE) {
    return `File exceeds the ${MAX_PDF_FEATURE_SIZE_MB} MB limit for this feature`;
  }
  return null;
}

// ============================================================================
// File validation
// ============================================================================

export function validateFileExtension(filename: string): ValidationResult {
  const ext = '.' + filename.split('.').pop()?.toLowerCase();
  if (!ext || !(ALLOWED_UPLOAD_EXTENSIONS as readonly string[]).includes(ext)) {
    return { valid: false, error: `File type not allowed. Accepted: ${ALLOWED_UPLOAD_EXTENSIONS.join(', ')}` };
  }
  return { valid: true };
}

export function validateFileMimeType(mimeType: string): ValidationResult {
  if (!(ALLOWED_UPLOAD_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return { valid: false, error: `MIME type not allowed: ${mimeType}` };
  }
  return { valid: true };
}

export function validateFileForEmailAttachment(file: { size: number; name: string }): ValidationResult {
  if (file.size > MAX_EMAIL_ATTACHMENT_SIZE) {
    return { valid: false, error: `Attachment exceeds ${MAX_EMAIL_ATTACHMENT_SIZE_MB} MB limit` };
  }
  return validateFileExtension(file.name);
}

// ============================================================================
// String sanitization
// ============================================================================

/**
 * Sanitize user input: trim, collapse whitespace, strip control chars.
 * Does NOT truncate — caller decides length.
 */
export function sanitizeInput(input: string): string {
  return input
    .trim()
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '') // control chars
    .replace(/\s+/g, ' '); // collapse whitespace
}

/**
 * Sanitize multi-line user input: strip control characters, normalize line
 * endings, but KEEP newlines.
 *
 * sanitizeInput() collapses all whitespace, which flattens a paragraph into a
 * single line — right for a name or a hostname, lossy for a message body. Runs
 * of blank lines are capped at one so a value can't be padded out vertically.
 * Does NOT truncate — caller decides length.
 */
export function sanitizeMultiline(input: string): string {
  return input
    .trim()
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '') // control chars; \n is not in this set
    .replace(/[^\S\n]+/g, ' ')                        // collapse spaces/tabs, keep newlines
    .replace(/\n{3,}/g, '\n\n');                      // at most one blank line
}

/**
 * Escape a string for safe interpolation into HTML.
 *
 * MANDATORY for any user-supplied value that ends up in an HTML email body or
 * any other markup we build by hand — without it, a user-supplied value can
 * inject markup into the notification we read.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sanitize value for Excel output (prevent formula injection).
 */
export function sanitizeExcelValue(value: string): string {
  const dangerous = ['=', '+', '-', '@', '\t', '\r'];
  if (dangerous.some((ch) => value.startsWith(ch))) {
    return `'${value}`;
  }
  return value;
}

// ============================================================================
// Field validators
// ============================================================================

export function validateTextField(
  value: string,
  fieldName: string,
  maxLength: number
): ValidationResult {
  const cleaned = sanitizeInput(value);
  if (!cleaned) {
    return { valid: false, error: `${fieldName} is required` };
  }
  if (cleaned.length > maxLength) {
    return { valid: false, error: `${fieldName} must be at most ${maxLength} characters` };
  }
  return { valid: true };
}

/**
 * Validate that an unknown value is an integer within [min, max].
 * Accepts numeric strings as well as numbers — useful for JSON bodies that
 * may serialize numbers as strings.
 */
export function validatePositiveInteger(
  value: unknown,
  fieldName: string,
  min: number,
  max: number
): ValidationResult {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : NaN;
  if (!Number.isInteger(n)) {
    return { valid: false, error: `${fieldName} must be an integer` };
  }
  if (n < min) {
    return { valid: false, error: `${fieldName} must be at least ${min}` };
  }
  if (n > max) {
    return { valid: false, error: `${fieldName} must be at most ${max}` };
  }
  return { valid: true };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateEmail(email: string): ValidationResult {
  const cleaned = sanitizeInput(email).toLowerCase();
  if (!cleaned) {
    return { valid: false, error: 'Email is required' };
  }
  if (cleaned.length > FIELD_LIMITS.email) {
    return { valid: false, error: `Email must be at most ${FIELD_LIMITS.email} characters` };
  }
  if (!EMAIL_RE.test(cleaned)) {
    return { valid: false, error: 'Invalid email address' };
  }
  return { valid: true };
}

export function validateEmailField(value: string, fieldName: string): ValidationResult {
  const result = validateEmail(value);
  if (!result.valid && result.error) {
    result.error = result.error.replace('Email', fieldName);
  }
  return result;
}

const PHONE_RE = /^[+]?[\d\s\-().]{5,30}$/;

export function validatePhone(phone: string): ValidationResult {
  const cleaned = sanitizeInput(phone);
  if (!cleaned) {
    return { valid: false, error: 'Phone is required' };
  }
  if (!PHONE_RE.test(cleaned)) {
    return { valid: false, error: 'Invalid phone number' };
  }
  return { valid: true };
}

export function validateName(name: string): ValidationResult {
  return validateTextField(name, 'Name', FIELD_LIMITS.name);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateUuid(value: string): ValidationResult {
  if (!UUID_RE.test(value)) {
    return { valid: false, error: 'Invalid ID format' };
  }
  return { valid: true };
}

// ============================================================================
// Private-network host validation (Quick Connect tunnel target).
//
// SECURITY: Quick Connect mints a raw tunnel token for a USER-SUPPLIED host, so
// the target must be a literal private-range IPv4 — never a hostname. A prefix
// regex like /^10\./ wrongly passes `10.evil.com` / `192.168.1.1.attacker.com`;
// if the DMZ relay resolves DNS that is an SSRF-allowlist bypass to an
// attacker-controlled public IP. We parse and range-check each octet and reject
// anything non-numeric. The relay enforces the same rule — this is the
// defense-in-depth check on our side.
// ============================================================================

/** RFC1918 private ranges Quick Connect is allowed to reach. Loopback is
 *  intentionally excluded — from the relay's vantage 127.x is the relay box
 *  itself, not a user's LAN host. */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;      // digits only, 1-3 of them
    if (p.length > 1 && p[0] === '0') return false; // no leading-zero / octal tricks
    const n = Number(p);
    if (n > 255) return false;                    // real octet bound
    octets.push(n);
  }
  const [a, b] = octets;
  if (a === 10) return true;                       // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true;         // 192.168.0.0/16
  return false;
}

/**
 * Validate a Quick Connect tunnel host. Accepts ONLY a literal private-range
 * IPv4 (each octet range-checked 0-255). Rejects hostnames outright — a
 * resolvable name could point at a public IP and defeat the private-only guard.
 */
export function validatePrivateHost(host: string): ValidationResult {
  const cleaned = host.trim();
  if (!cleaned) return { valid: false, error: 'Host is required' };
  if (cleaned.length > 15) {
    // Longest valid IPv4 literal is 15 chars ("255.255.255.255").
    return { valid: false, error: 'Invalid host' };
  }
  if (!isPrivateIpv4(cleaned)) {
    return {
      valid: false,
      error: 'Host must be a private-network IPv4 address (e.g. 192.168.1.50)',
    };
  }
  return { valid: true };
}

// ============================================================================
// VDI pool input limits + validators (shared client + server)
//
// Input-shape bounds live here alongside WORKSPACE_LIMITS. Runtime LEASING
// behavior (lease TTL, per-user caps) lives in lib/vdi-broker-limits.ts instead.
// ============================================================================

export const VDI_POOL_LIMITS = {
  maxPoolsPerWorkspace: 100,
  nameMaxLength: 255,
  descriptionMaxLength: 500,
  minReadyMin: 0,
  minReadyMax: 200,
  // The pool's ONE size. target_size 0 = provision nothing, so the floor is 0 (not 1) —
  // max_size was retired 2026-07-28 and this is the only ceiling a pool has left.
  targetSizeMax: 500,
  vlanIdMin: 0,
  vlanIdMax: 4094,
  // NetBIOS short names are <=15 chars; an FQDN can be longer, and both are accepted.
  signInDomainMaxLength: 255,
  // Hardware bounds MUST match the executing agent's MaxVmCpuCount / MaxVmMemoryMB
  // (hyperv-remote-agent/limits.go, mirrored in hyperv-agent + hpe-agent). While the UI
  // allowed more than the agent did, a pool saved happily and then failed EVERY clone at
  // agent validation — the mismatch surfaced as a broken pool, not a rejected input.
  // Raise both sides together or not at all.
  cpuMin: 1,
  cpuMax: 24,
  memoryMbMin: 512,
  memoryMbMax: 65536, // 64 GB
} as const;

export const VDI_ASSIGNMENT_MODELS = ['pooled', 'personal'] as const;

/** Per-pool client routing policy — how pool sessions pick direct LAN vs relay.
 *  Stated by the server with every lease; native clients only (browser always relays). */
export const VDI_POOL_CONNECT_MODES = ['auto', 'relay-only', 'direct-only'] as const;

// VM naming was REMOVED from pool input 2026-07-28. Names are a system-generated
// friendly LABEL (VDI_VM_NAME_PREFIX + a short random code), not something an admin
// types and not an identity — identity is the hypervisor handle (GUID on Hyper-V,
// vmid + name on Proxmox). validateNamingPattern() and the {n}/{r} pattern grammar went
// with it.

/** Numeric sizing checks shared by pool create + update. */
export function validatePoolSizing(input: {
  minReady?: unknown;
  cpu?: unknown;
  memoryMb?: unknown;
}): ValidationResult {
  const minReady = validatePositiveInteger(input.minReady, 'Minimum ready', VDI_POOL_LIMITS.minReadyMin, VDI_POOL_LIMITS.minReadyMax);
  if (!minReady.valid) return minReady;
  const cpu = validatePositiveInteger(input.cpu, 'CPU', VDI_POOL_LIMITS.cpuMin, VDI_POOL_LIMITS.cpuMax);
  if (!cpu.valid) return cpu;
  const mem = validatePositiveInteger(input.memoryMb, 'Memory (MB)', VDI_POOL_LIMITS.memoryMbMin, VDI_POOL_LIMITS.memoryMbMax);
  if (!mem.valid) return mem;
  return { valid: true };
}

export interface PoolInputFields {
  name?: unknown;
  description?: unknown;
  assignmentModel?: unknown;
  goldenImageId?: unknown;
  // Proxmox: clone off a TEMPLATE (vmid+node) instead of a golden image.
  proxmoxTemplateVmid?: unknown;
  proxmoxNode?: unknown;
  proxmoxFull?: unknown;
  // Morpheus / HPE VM Essentials: the provision context object (see validateMorpheusConfig).
  morpheusConfig?: unknown;
  minReady?: unknown;
  cpu?: unknown;
  memoryMb?: unknown;
  enabled?: unknown;
  vlanId?: unknown;
  signInDomain?: unknown;
  connectMode?: unknown;
}

/** Full validation for CREATE (all core fields required). */
export function validatePoolInput(input: PoolInputFields): ValidationResult {
  const name = validateTextField(String(input.name ?? ''), 'Pool name', VDI_POOL_LIMITS.nameMaxLength);
  if (!name.valid) return name;
  if (typeof input.description === 'string' && input.description.length > VDI_POOL_LIMITS.descriptionMaxLength) {
    return { valid: false, error: `Description must be at most ${VDI_POOL_LIMITS.descriptionMaxLength} characters` };
  }
  if (!(VDI_ASSIGNMENT_MODELS as readonly string[]).includes(String(input.assignmentModel))) {
    return { valid: false, error: 'Assignment model must be "pooled" or "personal"' };
  }
  // A pool clones off EXACTLY ONE of: a Hyper-V golden image, a Proxmox template
  // (vmid+node), or a Morpheus provision context (morpheusConfig).
  const hasTemplate =
    input.proxmoxTemplateVmid !== undefined &&
    input.proxmoxTemplateVmid !== null &&
    input.proxmoxTemplateVmid !== '' &&
    Number(input.proxmoxTemplateVmid) > 0;
  const hasMorpheus = input.morpheusConfig !== undefined && input.morpheusConfig !== null;
  const hasGolden =
    typeof input.goldenImageId === 'string' && input.goldenImageId.trim() !== '';
  if (hasMorpheus) {
    if (hasTemplate || hasGolden) {
      return { valid: false, error: 'A pool clones from one source only: golden image, Proxmox template or Morpheus' };
    }
    const m = validateMorpheusConfig(input.morpheusConfig);
    if (!m.valid) return m;
  } else if (hasTemplate) {
    const vmid = Number(input.proxmoxTemplateVmid);
    if (!Number.isInteger(vmid) || vmid < 100 || vmid > 999999999) {
      return { valid: false, error: 'Proxmox template VMID must be an integer >= 100' };
    }
    if (!String(input.proxmoxNode ?? '').trim()) {
      return { valid: false, error: 'Proxmox node is required for a template pool' };
    }
  } else {
    const img = validateUuid(String(input.goldenImageId ?? ''));
    if (!img.valid) return { valid: false, error: 'Invalid golden image selection' };
  }
  if (input.vlanId !== undefined && input.vlanId !== null && input.vlanId !== '') {
    const vlan = Number(input.vlanId);
    if (!Number.isInteger(vlan) || vlan < VDI_POOL_LIMITS.vlanIdMin || vlan > VDI_POOL_LIMITS.vlanIdMax) {
      return { valid: false, error: `VLAN ID must be an integer between ${VDI_POOL_LIMITS.vlanIdMin} and ${VDI_POOL_LIMITS.vlanIdMax}` };
    }
  }
  return validatePoolSizing(input);
}

/**
 * Validate a Morpheus / HPE VM Essentials pool's provision context and return it
 * NORMALIZED (only known keys, exact types) — the route stores `value`, never the raw
 * body. All fields are required except storageTypeId / resourcePoolId (empty → null).
 * No silent defaults: a missing required field is an error, not a guess.
 */
export function validateMorpheusConfig(
  input: unknown
): { valid: true; value: MorpheusPoolConfig } | { valid: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, error: 'Morpheus settings are required' };
  }
  const c = input as Record<string, unknown>;
  const L = MORPHEUS_POOL_LIMITS;

  const ids: Array<[keyof MorpheusPoolConfig, string]> = [
    ['zoneId', 'Morpheus cloud (zone) ID'],
    ['siteId', 'Morpheus group (site) ID'],
    ['layoutId', 'Morpheus layout ID'],
    ['planId', 'Morpheus plan ID'],
    ['imageId', 'Morpheus image ID'],
    ['datastoreId', 'Morpheus datastore ID'],
  ];
  const nums: Record<string, number> = {};
  for (const [key, label] of ids) {
    const r = validatePositiveInteger(c[key], label, L.idMin, L.idMax);
    if (!r.valid) return { valid: false, error: r.error ?? `${label} is invalid` };
    nums[key] = Number(c[key]);
  }

  const vol = validatePositiveInteger(c.rootVolumeGb, 'Root volume (GB)', L.rootVolumeGbMin, L.rootVolumeGbMax);
  if (!vol.valid) return { valid: false, error: vol.error ?? 'Root volume (GB) is invalid' };

  const networkId = typeof c.networkId === 'string' ? c.networkId.trim() : '';
  if (!networkId || networkId.length > L.networkIdMaxLength || !/^[A-Za-z0-9_-]+$/.test(networkId)) {
    return {
      valid: false,
      error: `Morpheus network ID is required (letters, digits, "-" or "_", at most ${L.networkIdMaxLength} characters)`,
    };
  }

  let storageTypeId: number | null = null;
  if (c.storageTypeId !== undefined && c.storageTypeId !== null && c.storageTypeId !== '') {
    const st = validatePositiveInteger(c.storageTypeId, 'Morpheus storage type ID', L.idMin, L.idMax);
    if (!st.valid) return { valid: false, error: st.error ?? 'Morpheus storage type ID is invalid' };
    storageTypeId = Number(c.storageTypeId);
  }

  let resourcePoolId: string | null = null;
  if (c.resourcePoolId !== undefined && c.resourcePoolId !== null && String(c.resourcePoolId).trim() !== '') {
    if (typeof c.resourcePoolId !== 'string') {
      return { valid: false, error: 'Morpheus resource pool ID must be text' };
    }
    const rp = c.resourcePoolId.trim();
    if (rp.length > L.resourcePoolIdMaxLength || !/^[A-Za-z0-9_.:-]+$/.test(rp)) {
      return {
        valid: false,
        error: `Morpheus resource pool ID may use letters, digits, ".", ":", "-" or "_" (at most ${L.resourcePoolIdMaxLength} characters)`,
      };
    }
    resourcePoolId = rp;
  }

  for (const key of ['uefi', 'secureBoot', 'tpm'] as const) {
    if (typeof c[key] !== 'boolean') {
      return { valid: false, error: `Morpheus "${key}" must be true or false` };
    }
  }

  return {
    valid: true,
    value: {
      zoneId: nums.zoneId,
      siteId: nums.siteId,
      layoutId: nums.layoutId,
      planId: nums.planId,
      imageId: nums.imageId,
      networkId,
      datastoreId: nums.datastoreId,
      storageTypeId,
      rootVolumeGb: Number(c.rootVolumeGb),
      resourcePoolId,
      uefi: c.uefi as boolean,
      secureBoot: c.secureBoot as boolean,
      tpm: c.tpm as boolean,
    },
  };
}

/** Validation for UPDATE — mutable policy fields only (model/image are fixed). */
export function validatePoolUpdate(input: PoolInputFields): ValidationResult {
  const name = validateTextField(String(input.name ?? ''), 'Pool name', VDI_POOL_LIMITS.nameMaxLength);
  if (!name.valid) return name;
  if (typeof input.description === 'string' && input.description.length > VDI_POOL_LIMITS.descriptionMaxLength) {
    return { valid: false, error: `Description must be at most ${VDI_POOL_LIMITS.descriptionMaxLength} characters` };
  }
  // Optional (a caller that predates the field omits it and the stored value is kept);
  // when present it must be one of the known policies — never stored raw.
  if (
    input.connectMode !== undefined &&
    input.connectMode !== null &&
    !(VDI_POOL_CONNECT_MODES as readonly string[]).includes(String(input.connectMode))
  ) {
    return { valid: false, error: 'Connect mode must be one of: auto, relay-only, direct-only' };
  }
  return validatePoolSizing(input);
}

// ============================================================================
// VDI golden-image input limits + validators (shared client + server)
//
// A golden image is the generalized parent VHDX that pools clone from. This
// covers REGISTER (point the control plane at an already-prepared VHDX) and
// metadata UPDATE. The prep workflow (generalize a VM -> image) is separate.
// ============================================================================

export const VDI_IMAGE_LIMITS = {
  maxImagesPerWorkspace: 100,
  nameMaxLength: 255,
  descriptionMaxLength: 500,
  osTypeMaxLength: 50,
  sourceVmNameMaxLength: 255,
  pathMaxLength: 1024,
  // Same rule as VDI_POOL_LIMITS: these are the DEFAULTS a pool inherits, so they must
  // stay within what the agent will actually accept (64 GB / 24 vCPU).
  cpuMin: 1,
  cpuMax: 24,
  memoryMbMin: 512,
  memoryMbMax: 65536, // 64 GB
  generationMin: 1,
  generationMax: 2,
  vhdSizeGbMin: 1,
  vhdSizeGbMax: 4096,
} as const;

// A golden parent must be a FLAT .vhd(x) — never a checkpoint (.avhdx). Defense-
// in-depth: reject shell/PS metacharacters before the path ever reaches the agent
// (the agent re-validates too). The path goes into a parameterized query, so this
// is about the downstream PowerShell, not SQL.
export function validateVhdxPath(p: string): ValidationResult {
  const path = String(p ?? '').trim();
  if (!path) return { valid: false, error: 'VHDX path is required' };
  if (path.length > VDI_IMAGE_LIMITS.pathMaxLength) {
    return { valid: false, error: `VHDX path must be at most ${VDI_IMAGE_LIMITS.pathMaxLength} characters` };
  }
  // Reject UNC / network paths: a remote parent disk makes the Hyper-V host
  // authenticate outbound over SMB (NTLM leak/relay) and lets an attacker control
  // the base image the clone boots from. Goldens must be LOCAL (drive-letter; CSV
  // volumes mount locally, e.g. C:\ClusterStorage\...). The agent re-checks too.
  if (path.startsWith('\\\\') || path.startsWith('//')) {
    return { valid: false, error: 'VHDX path must be a local path, not a UNC/network path' };
  }
  if (!/^[A-Za-z]:\\/.test(path)) {
    return { valid: false, error: 'VHDX path must be a local drive path (e.g. C:\\...)' };
  }
  const low = path.toLowerCase();
  // A checkpoint disk (.avhdx) also ends with ".vhdx" — reject it explicitly
  // BEFORE the generic suffix check, or a live differencing checkpoint would
  // sail through and pools would clone off a shared, writable parent (corruption).
  if (low.endsWith('.avhdx')) {
    return { valid: false, error: 'VHDX path must be a flat .vhdx, not a checkpoint (.avhdx)' };
  }
  if (!low.endsWith('.vhdx') && !low.endsWith('.vhd')) {
    return { valid: false, error: 'VHDX path must point to a .vhdx file' };
  }
  if (/['"`;|&$<>\r\n]/.test(path)) {
    return { valid: false, error: 'VHDX path contains invalid characters' };
  }
  return { valid: true };
}

export interface ImageInputFields {
  name?: unknown;
  description?: unknown;
  osType?: unknown;
  hostId?: unknown;
  baseVhdxPath?: unknown;
  sourceVmName?: unknown;
  cpu?: unknown;
  memoryMb?: unknown;
  generation?: unknown;
  vhdSizeGb?: unknown;
  fslogixBaked?: unknown;
  agentBaked?: unknown;
}

function validateImageSpec(input: ImageInputFields): ValidationResult {
  const cpu = validatePositiveInteger(input.cpu, 'CPU', VDI_IMAGE_LIMITS.cpuMin, VDI_IMAGE_LIMITS.cpuMax);
  if (!cpu.valid) return cpu;
  const mem = validatePositiveInteger(input.memoryMb, 'Memory (MB)', VDI_IMAGE_LIMITS.memoryMbMin, VDI_IMAGE_LIMITS.memoryMbMax);
  if (!mem.valid) return mem;
  const gen = validatePositiveInteger(input.generation, 'Generation', VDI_IMAGE_LIMITS.generationMin, VDI_IMAGE_LIMITS.generationMax);
  if (!gen.valid) return gen;
  if (input.vhdSizeGb !== undefined && input.vhdSizeGb !== null && input.vhdSizeGb !== '') {
    const sz = validatePositiveInteger(input.vhdSizeGb, 'VHD size (GB)', VDI_IMAGE_LIMITS.vhdSizeGbMin, VDI_IMAGE_LIMITS.vhdSizeGbMax);
    if (!sz.valid) return sz;
  }
  return { valid: true };
}

/** Full validation for REGISTER (point at an existing prepared VHDX). */
export function validateImageInput(input: ImageInputFields): ValidationResult {
  const name = validateTextField(String(input.name ?? ''), 'Image name', VDI_IMAGE_LIMITS.nameMaxLength);
  if (!name.valid) return name;
  if (typeof input.description === 'string' && input.description.length > VDI_IMAGE_LIMITS.descriptionMaxLength) {
    return { valid: false, error: `Description must be at most ${VDI_IMAGE_LIMITS.descriptionMaxLength} characters` };
  }
  const os = validateTextField(String(input.osType ?? ''), 'OS type', VDI_IMAGE_LIMITS.osTypeMaxLength);
  if (!os.valid) return os;
  const path = validateVhdxPath(String(input.baseVhdxPath ?? ''));
  if (!path.valid) return path;
  if (input.hostId !== undefined && input.hostId !== null && input.hostId !== '') {
    const host = validateUuid(String(input.hostId));
    if (!host.valid) return { valid: false, error: 'Invalid host selection' };
  }
  if (typeof input.sourceVmName === 'string' && input.sourceVmName.length > VDI_IMAGE_LIMITS.sourceVmNameMaxLength) {
    return { valid: false, error: `Source VM name must be at most ${VDI_IMAGE_LIMITS.sourceVmNameMaxLength} characters` };
  }
  return validateImageSpec(input);
}

// A cluster_id is a hostname / failover-cluster name the agent self-derives. Letters,
// digits, dot, hyphen, underscore; must start alphanumeric. Bounded to the column width.
const CLUSTER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export function validateClusterId(value: string): ValidationResult {
  const cleaned = String(value ?? '').trim();
  if (!cleaned) return { valid: false, error: 'Cluster is required' };
  if (!CLUSTER_ID_RE.test(cleaned)) return { valid: false, error: 'Invalid cluster identifier' };
  return { valid: true };
}

export interface ReplicaInputFields {
  clusterId?: unknown;
  baseVhdxPath?: unknown;
  status?: unknown;
  notes?: unknown;
  sourcePath?: unknown; // present ⇒ automate the copy (replicate) instead of register-existing
}

const REPLICA_STATUSES = ['pending', 'replicating', 'ready', 'error'];

/**
 * A COPY SOURCE (robocopy input) — unlike the boot PARENT (validateVhdxPath, local-only
 * to avoid an NTLM-relay boot disk), this may be a UNC share because a cross-cluster copy
 * needs a network source. It's a ONE-TIME read that produces a LOCAL copy — the copy, not
 * the source, becomes the parent — so the boot-disk risk doesn't apply. Still reject shell
 * metacharacters and require a flat .vhd(x). The agent re-validates before use.
 */
export function validateCopySourcePath(p: string): ValidationResult {
  const path = String(p ?? '').trim();
  if (!path) return { valid: false, error: 'Source path is required' };
  if (path.length > VDI_IMAGE_LIMITS.pathMaxLength) {
    return { valid: false, error: `Source path must be at most ${VDI_IMAGE_LIMITS.pathMaxLength} characters` };
  }
  const isUnc = path.startsWith('\\\\');
  const isLocal = /^[A-Za-z]:\\/.test(path);
  if (!isUnc && !isLocal) {
    return { valid: false, error: 'Source must be a local (C:\\...) or UNC (\\\\server\\share\\...) path' };
  }
  const low = path.toLowerCase();
  if (low.endsWith('.avhdx')) {
    return { valid: false, error: 'Source must be a flat .vhdx, not a checkpoint (.avhdx)' };
  }
  if (!low.endsWith('.vhdx') && !low.endsWith('.vhd')) {
    return { valid: false, error: 'Source must point to a .vhdx file' };
  }
  if (/['"`;|&$<>\r\n]/.test(path)) {
    return { valid: false, error: 'Source path contains invalid characters' };
  }
  return { valid: true };
}

/** Validation for registering a per-cluster golden replica (cluster + target VHDX path,
 * plus an optional copy source when automating the replication). */
export function validateReplicaInput(input: ReplicaInputFields): ValidationResult {
  const cluster = validateClusterId(String(input.clusterId ?? ''));
  if (!cluster.valid) return cluster;
  const path = validateVhdxPath(String(input.baseVhdxPath ?? ''));
  if (!path.valid) return path;
  // Optional copy source — when present the server automates the copy (status
  // 'replicating' → agent robocopies → 'ready') instead of trusting a pre-copied path.
  if (input.sourcePath !== undefined && input.sourcePath !== null && input.sourcePath !== '') {
    const src = validateCopySourcePath(String(input.sourcePath));
    if (!src.valid) return src;
  }
  if (input.status !== undefined && input.status !== null && input.status !== '') {
    if (!REPLICA_STATUSES.includes(String(input.status))) {
      return { valid: false, error: 'Invalid replica status' };
    }
  }
  if (typeof input.notes === 'string' && input.notes.length > VDI_IMAGE_LIMITS.descriptionMaxLength) {
    return { valid: false, error: `Notes must be at most ${VDI_IMAGE_LIMITS.descriptionMaxLength} characters` };
  }
  return { valid: true };
}

/** Validation for metadata UPDATE — name/description/flags only (path/version fixed). */
export function validateImageUpdate(input: ImageInputFields): ValidationResult {
  const name = validateTextField(String(input.name ?? ''), 'Image name', VDI_IMAGE_LIMITS.nameMaxLength);
  if (!name.valid) return name;
  if (typeof input.description === 'string' && input.description.length > VDI_IMAGE_LIMITS.descriptionMaxLength) {
    return { valid: false, error: `Description must be at most ${VDI_IMAGE_LIMITS.descriptionMaxLength} characters` };
  }
  return { valid: true };
}

// Desktop IDs are UUIDs for every provider.

export function validateDesktopId(value: string): ValidationResult {
  if (!value || typeof value !== 'string') {
    return { valid: false, error: 'Invalid desktop ID' };
  }
  if (value.length > 64) {
    return { valid: false, error: 'Invalid desktop ID' };
  }
  if (UUID_RE.test(value)) {
    return { valid: true };
  }
  return { valid: false, error: 'Invalid desktop ID' };
}

export function validateFilenameTemplate(template: string): ValidationResult {
  return validateTextField(template, 'Filename template', FIELD_LIMITS.filenameTemplate);
}

export function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').substring(0, 255);
}

export function validatePostalCode(code: string): ValidationResult {
  const cleaned = sanitizeInput(code);
  if (!cleaned) {
    return { valid: false, error: 'Postal code is required' };
  }
  if (cleaned.length > FIELD_LIMITS.postalCode) {
    return { valid: false, error: `Postal code must be at most ${FIELD_LIMITS.postalCode} characters` };
  }
  return { valid: true };
}

export function validatePassword(password: string): ValidationResult {
  if (!password) {
    return { valid: false, error: 'Password is required' };
  }
  if (password.length < 8) {
    return { valid: false, error: 'Password must be at least 8 characters' };
  }
  if (password.length > FIELD_LIMITS.password) {
    return { valid: false, error: `Password must be at most ${FIELD_LIMITS.password} characters` };
  }
  return { valid: true };
}

// ============================================================================
// Active Directory provisioning validators (VDI user + group creation).
//
// SECURITY: these values are interpolated into ADSI/PowerShell on the agent
// (which re-validates as defense-in-depth), so we reject LDAP/PS/DN
// metacharacters HERE too — client + server. Lengths mirror the agent's limits.go.
// ============================================================================
export const AD_FIELD_LIMITS = {
  sam: 20, // sAMAccountName hard limit
  displayName: 64, // becomes the AD CN
  groupName: 64, // group sAMAccountName/CN
  passwordMin: 12,
  passwordMax: 128,
} as const;

// login-name / group-name safe subset (no spaces, no LDAP/PS metachars)
const AD_SAM_RE = /^[a-zA-Z0-9._-]+$/;
// DN metachars that must never appear in a CN component
const AD_DISPLAY_BAD_RE = /[",;<>=+\\#\r\n]/;

export function validateSamAccountName(value: string): ValidationResult {
  const v = sanitizeInput(value);
  if (!v) return { valid: false, error: 'Login name is required' };
  if (v.length > AD_FIELD_LIMITS.sam) {
    return { valid: false, error: `Login name must be at most ${AD_FIELD_LIMITS.sam} characters` };
  }
  if (!AD_SAM_RE.test(v)) {
    return { valid: false, error: 'Login name may contain only letters, digits, dot, underscore, hyphen' };
  }
  return { valid: true };
}

/**
 * Canonical form of a WINDOWS sign-in name — the VDI pool entitlement identity
 * (vdi_pool_members.os_username). Deliberately unrelated to the app's OAuth email,
 * which only exists to authenticate API callers: the Windows account is what the
 * user actually signs into a desktop with, and the two never map to each other.
 *
 * The same account gets typed three ways depending on the surface — `jdoe`,
 * `CORP\jdoe` (needed for NLA through the relay), `jdoe@corp.com` — so every read
 * AND write funnels through here to land on one bare, lowercased name. Without it,
 * granting `jdoe` silently wouldn't match a user who typed `CORP\jdoe` at connect.
 *
 * Returns '' for anything unusable; callers MUST treat that as a refusal.
 */
export function normalizeOsUsername(value: string): string {
  const v = sanitizeInput(value).trim();
  if (!v) return '';
  // DOMAIN\user -> user (lastIndexOf also absorbs a doubled backslash from JSON)
  const afterDomain = v.includes('\\') ? v.slice(v.lastIndexOf('\\') + 1) : v;
  // user@domain -> user
  const bare = afterDomain.includes('@') ? afterDomain.slice(0, afterDomain.indexOf('@')) : afterDomain;
  return bare.trim().toLowerCase();
}

/**
 * Validate a Windows sign-in name for entitlement. Normalizes first so the 20-char
 * cap applies to the bare sAMAccountName (AD's own limit) and a domain prefix or
 * UPN suffix can't falsely trip it.
 */
export function validateOsUsername(value: string): ValidationResult {
  const v = normalizeOsUsername(value);
  if (!v) return { valid: false, error: 'Windows username is required' };
  if (v.length > AD_FIELD_LIMITS.sam) {
    return { valid: false, error: `Windows username must be at most ${AD_FIELD_LIMITS.sam} characters` };
  }
  if (!AD_SAM_RE.test(v)) {
    return { valid: false, error: 'Windows username may contain only letters, digits, dot, underscore, hyphen' };
  }
  return { valid: true };
}

export function validateAdGroupName(value: string): ValidationResult {
  const v = sanitizeInput(value);
  if (!v) return { valid: false, error: 'Group name is required' };
  if (v.length > AD_FIELD_LIMITS.groupName) {
    return { valid: false, error: `Group name must be at most ${AD_FIELD_LIMITS.groupName} characters` };
  }
  if (!AD_SAM_RE.test(v)) {
    return { valid: false, error: 'Group name may contain only letters, digits, dot, underscore, hyphen' };
  }
  return { valid: true };
}

export function validateAdDisplayName(value: string): ValidationResult {
  const v = sanitizeInput(value);
  if (!v) return { valid: false, error: 'Display name is required' };
  if (v.length > AD_FIELD_LIMITS.displayName) {
    return { valid: false, error: `Display name must be at most ${AD_FIELD_LIMITS.displayName} characters` };
  }
  if (AD_DISPLAY_BAD_RE.test(v)) {
    return { valid: false, error: 'Display name contains invalid characters' };
  }
  return { valid: true };
}

/**
 * The admin-supplied INITIAL password for a new AD user. AD enforces domain
 * complexity itself; we bound length + reject control characters (they would
 * corrupt the env-var handoff to the agent's child PowerShell). NOT run through
 * sanitizeInput — a password must be used verbatim.
 */
export function validateInitialPassword(value: string): ValidationResult {
  if (!value) return { valid: false, error: 'Password is required' };
  if (value.length < AD_FIELD_LIMITS.passwordMin) {
    return { valid: false, error: `Password must be at least ${AD_FIELD_LIMITS.passwordMin} characters` };
  }
  if (value.length > AD_FIELD_LIMITS.passwordMax) {
    return { valid: false, error: `Password must be at most ${AD_FIELD_LIMITS.passwordMax} characters` };
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) {
      return { valid: false, error: 'Password contains invalid characters' };
    }
  }
  return { valid: true };
}

export function validateTags(tags: string[]): ValidationResult {
  if (tags.length > 50) {
    return { valid: false, error: 'Maximum 50 tags allowed' };
  }
  for (const tag of tags) {
    if (tag.length > FIELD_LIMITS.tag) {
      return { valid: false, error: `Tag must be at most ${FIELD_LIMITS.tag} characters` };
    }
  }
  return { valid: true };
}

// ============================================================================
// Admin-specific validators
// ============================================================================

export function validateWorkspaceName(name: string): ValidationResult {
  const cleaned = sanitizeInput(name);
  if (!cleaned) {
    return { valid: false, error: 'Workspace name is required' };
  }
  if (cleaned.length > WORKSPACE_LIMITS.maxNameLength) {
    return { valid: false, error: `Workspace name must be at most ${WORKSPACE_LIMITS.maxNameLength} characters` };
  }
  if (cleaned.length < 2) {
    return { valid: false, error: 'Workspace name must be at least 2 characters' };
  }
  return { valid: true };
}

export function validateInviteEmail(email: string): ValidationResult {
  return validateEmail(email);
}

// ============================================================================
// MFA validators
// ============================================================================

const TOTP_CODE_RE = /^\d{6}$/;

export function validateTotpCode(code: string): ValidationResult {
  if (!code || !TOTP_CODE_RE.test(code)) {
    return { valid: false, error: 'Code must be exactly 6 digits' };
  }
  return { valid: true };
}

const RECOVERY_CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/i;

export function validateRecoveryCode(code: string): ValidationResult {
  if (!code || !RECOVERY_CODE_RE.test(code.trim())) {
    return { valid: false, error: 'Invalid recovery code format' };
  }
  return { valid: true };
}

// ============================================================================
// Native-client PKCE validators (RFC 7636)
//
// These guard the mobile sign-in handoff. Every one of them is a HARD reject on
// anything unexpected — the values arrive from a URL that any site can craft, and
// the whole point of the exchange is that a malformed half of it proves nothing.
// ============================================================================

/** base64url alphabet only — no padding, no '+', no '/'. */
const PKCE_B64URL_RE = /^[A-Za-z0-9_-]+$/;
/** RFC 7636 unreserved verifier alphabet. */
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]+$/;
/** sha256 → base64url is always exactly 43 chars unpadded. */
const PKCE_CHALLENGE_LENGTH = 43;
/** Our auth codes are sha256-sized hex (AUTH_CODE_BYTES * 2). */
const AUTH_CODE_RE = /^[a-f0-9]{64}$/;

/**
 * A PKCE code_challenge: base64url(sha256(verifier)), S256 only.
 * We never accept the 'plain' method — plain hands the verifier to whoever
 * intercepted the request, which is exactly the attacker we are defending against.
 */
export function validatePkceChallenge(value: string): ValidationResult {
  const v = (value ?? '').trim();
  if (v.length !== PKCE_CHALLENGE_LENGTH || !PKCE_B64URL_RE.test(v)) {
    return { valid: false, error: 'Invalid sign-in request' };
  }
  return { valid: true };
}

/** A PKCE code_verifier: 43-128 chars of the unreserved set. */
export function validatePkceVerifier(value: string): ValidationResult {
  const v = (value ?? '').trim();
  if (
    v.length < DESKTOP_TOKEN_LIMITS.PKCE_VERIFIER_MIN_LENGTH ||
    v.length > DESKTOP_TOKEN_LIMITS.PKCE_VERIFIER_MAX_LENGTH ||
    !PKCE_VERIFIER_RE.test(v)
  ) {
    return { valid: false, error: 'Invalid sign-in request' };
  }
  return { valid: true };
}

/** One of our one-time auth codes: 64 lowercase hex chars. */
export function validateAuthCode(value: string): ValidationResult {
  const v = (value ?? '').trim();
  if (!AUTH_CODE_RE.test(v)) {
    return { valid: false, error: 'Invalid sign-in request' };
  }
  return { valid: true };
}

// ============================================================================
// Local (username/password) login validators — shape only; the server does
// the real checks in lib/local-login.ts. Errors stay generic on purpose.
// ============================================================================

const LOCAL_USERNAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

export function validateLocalUsername(value: unknown): ValidationResult {
  const v = typeof value === 'string' ? value : '';
  if (
    v.length < LOCAL_LOGIN_LIMITS.usernameMinLength ||
    v.length > LOCAL_LOGIN_LIMITS.usernameMaxLength ||
    !LOCAL_USERNAME_RE.test(v)
  ) {
    return { valid: false, error: 'Invalid username or password' };
  }
  return { valid: true };
}

export function validateLocalLoginPassword(value: unknown): ValidationResult {
  if (typeof value !== 'string' || value.length === 0 || value.length > LOCAL_LOGIN_LIMITS.passwordMaxLength) {
    return { valid: false, error: 'Invalid username or password' };
  }
  return { valid: true };
}
