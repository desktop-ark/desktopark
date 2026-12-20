// ============================================================================
// Morpheus / HPE VM Essentials pool limits — single source for the bounds on
// a pool's morpheus_config (validated in lib/validation.ts, client + server).
// Never hard-code these inline.
// ============================================================================

export const MORPHEUS_POOL_LIMITS = {
  // Morpheus object ids (cloud/zone, group/site, layout, plan, virtual image,
  // datastore, storage type) are positive integers. Generous ceiling: anything a
  // JS number can hold exactly.
  idMin: 1,
  idMax: Number.MAX_SAFE_INTEGER,
  // Root volume size for each new instance, in GB.
  rootVolumeGbMin: 20,
  rootVolumeGbMax: 4096,
  // Network id as Morpheus reports it, e.g. "network-2".
  networkIdMaxLength: 64,
  // Resource pool id, e.g. "pool-1" (some clouds use dotted / colon forms).
  resourcePoolIdMaxLength: 128,
} as const;
