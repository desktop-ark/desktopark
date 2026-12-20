// ============================================================================
// Proxmox VE Provider — SERVER-SIDE ONLY
//
// The desktop LIST / delete / power path is byte-for-byte identical to Hyper-V:
// a DB-only provider over vdi_desktops driven by the OUTBOUND job queue, and the
// shared hyperv_cluster_state snapshot holds Proxmox host/VM state too (the agent
// ships the same contract). So this EXTENDS HyperVProvider and only re-brands the
// provider identity + capabilities. The one Proxmox-specific bit — resolving a
// clone off a TEMPLATE (vmid+node) instead of a VHDX path — lives in the
// reconciler / job-claim path, not here.
// ============================================================================

import { HyperVProvider } from "../hyperv/hyperv-provider";
import type { ProviderType, ProviderCapabilities, ProviderMetrics } from "../types";

const PROVIDER_DISPLAY_NAME = "Proxmox VE";

export class ProxmoxProvider extends HyperVProvider {
  readonly providerType: ProviderType = "proxmox";

  getCapabilities(): ProviderCapabilities {
    return {
      ...super.getCapabilities(),
      providerType: "proxmox",
      providerDisplayName: PROVIDER_DISPLAY_NAME,
    };
  }

  async getMetrics(): Promise<ProviderMetrics> {
    const m = await super.getMetrics();
    return { ...m, providerDisplayName: PROVIDER_DISPLAY_NAME };
  }
}
