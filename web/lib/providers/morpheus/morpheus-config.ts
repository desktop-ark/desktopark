// ============================================================================
// Morpheus / HPE VM Essentials pool config — the shape stored in
// vdi_pools.morpheus_config (JSONB). Plain types only: imported by the server
// (jobs claim, pools) AND the client (pool dialog), so nothing server-only here.
//
// It is the provision context the morpheus-agent needs for POST /api/instances.
// Every id comes from `morpheus-agent --discover`. Keys are stored verbatim and
// forwarded verbatim in MorpheusCloneSpec (lib/providers/hyperv/jobs.ts) — the
// agent's json tags match them, so renaming one breaks provisioning.
// ============================================================================

export interface MorpheusPoolConfig {
  zoneId: number;                // Morpheus cloud (zone) id
  siteId: number;                // Morpheus group (site) id
  layoutId: number;              // instance layout id
  planId: number;                // service plan id
  imageId: number;               // virtual image id the instance boots from
  networkId: string;             // network id as Morpheus reports it, e.g. "network-2"
  datastoreId: number;           // datastore for the root volume
  storageTypeId: number | null;  // root volume storage type (null = Morpheus default)
  rootVolumeGb: number;          // root volume size in GB
  resourcePoolId: string | null; // resource pool, e.g. "pool-1" (null = Morpheus default)
  uefi: boolean;
  secureBoot: boolean;
  tpm: boolean;
}
