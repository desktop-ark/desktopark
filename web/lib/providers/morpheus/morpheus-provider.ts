// ============================================================================
// HPE VM Essentials / Morpheus Provider — SERVER-SIDE ONLY (preview)
//
// Same shape as ProxmoxProvider: the desktop LIST / delete / power path is the
// DB-only provider over vdi_desktops driven by the OUTBOUND job queue, and the
// morpheus-agent ships the same check-in / snapshot contract as the other agents.
// So this EXTENDS HyperVProvider and only re-brands identity + capabilities. The
// Morpheus-specific bit — the provision context (morpheus_config on the pool) —
// is resolved into the clone spec on the jobs claim path, not here.
// ============================================================================

import { HyperVProvider } from "../hyperv/hyperv-provider";
import type { ProviderType, ProviderCapabilities, ProviderMetrics } from "../types";

const PROVIDER_DISPLAY_NAME = "HPE VM Essentials / Morpheus";

export class MorpheusProvider extends HyperVProvider {
  readonly providerType: ProviderType = "morpheus";

  getCapabilities(): ProviderCapabilities {
    return {
      ...super.getCapabilities(),
      providerType: "morpheus",
      providerDisplayName: PROVIDER_DISPLAY_NAME,
    };
  }

  async getMetrics(): Promise<ProviderMetrics> {
    const m = await super.getMetrics();
    return { ...m, providerDisplayName: PROVIDER_DISPLAY_NAME };
  }
}
