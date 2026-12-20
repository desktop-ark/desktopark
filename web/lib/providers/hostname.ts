// ---------------------------------------------------------------------------
// Hostname extraction — provider-specific logic (shared across Guacamole + RDP)
// ---------------------------------------------------------------------------

/**
 * Extract the RDP-connectable hostname/IP from provider-specific data.
 * Returns null if no suitable field is found.
 */
export function extractHostname(
  providerData: Record<string, unknown> | undefined,
  providerType: string
): string | null {
  if (!providerData) return null;

  switch (providerType) {
    case "aws-workspaces":
      return (providerData.ipAddress as string) ?? (providerData.computerName as string) ?? null;

    case "azure-avd":
      return (providerData.ipAddress as string) ?? (providerData.fqdn as string) ?? null;

    default:
      return (providerData.ipAddress as string)
        ?? (providerData.ip as string)
        ?? (providerData.hostname as string)
        ?? (providerData.server as string)
        ?? null;
  }
}
