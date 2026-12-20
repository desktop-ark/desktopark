"use client";

import { useState, useEffect } from "react";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import {
  Plug,
  Key,
  TestTube,
  Save,
  Circle,
  AlertTriangle,
  CheckCircle,
  Monitor,
  Cloud,
  Server,
  Shield,
  ShieldCheck,
  ShieldOff,
  Users,
} from "lucide-react";
import { PageHeader } from "../components/page-header";
import { MembersTab } from "./members-tab";
import { RelaysSection } from "./relays-section";
import { DeviceTokensSection } from "./device-tokens-section";
import { MachineKeysSection } from "./machine-keys-section";
import { cn } from "@/lib/utils";
import { useCapabilities, useConnection } from "@/lib/hooks/use-desktops";
import type { ProviderType } from "@/lib/providers/types";

type Tab = "connection" | "security" | "members";

const PROVIDER_OPTIONS: {
  type: ProviderType;
  label: string;
  description: string;
  icon: typeof Server;
}[] = [
  {
    type: "azure-avd",
    label: "Azure Virtual Desktop",
    description: "Cloud-managed desktops on Microsoft Azure",
    icon: Cloud,
  },
  {
    type: "hyperv",
    label: "Hyper-V",
    description: "Your own Hyper-V clusters, managed by our agent",
    icon: Server,
  },
  {
    type: "proxmox",
    label: "Proxmox VE",
    description: "Your own Proxmox cluster, managed by our agent",
    icon: Monitor,
  },
  {
    type: "morpheus",
    label: "HPE VM Essentials / Morpheus",
    description: "Your own HPE VM Essentials / Morpheus, managed by our agent (preview)",
    icon: Server,
  },
];
// NOTE: AWS WorkSpaces is deliberately ABSENT. It is benched in the provider
// factory and would throw on first use — and because a workspace's provider is
// immutable once chosen, offering it here would let a user permanently brick a
// workspace in one click. Re-add it to this list only together with its factory case.

export default function SettingsPage() {
  const { data: capabilities } = useCapabilities();
  const { data: connection } = useConnection();

  const isConfigured = capabilities?.configured ?? false;
  const currentProvider = capabilities?.providerType ?? null;

  const [activeTab, setActiveTab] = useState<Tab>("connection");
  const [selectedProvider, setSelectedProvider] = useState<ProviderType | null>(
    currentProvider
  );

  // AWS connection form state
  const [awsRegion, setAwsRegion] = useState("us-east-1");
  const [awsAccessKeyId, setAwsAccessKeyId] = useState("");
  const [awsSecretAccessKey, setAwsSecretAccessKey] = useState("");

  // Azure connection form state
  const [azureTenantId, setAzureTenantId] = useState("");
  const [azureClientId, setAzureClientId] = useState("");
  const [azureClientSecret, setAzureClientSecret] = useState("");
  const [azureSubscriptionId, setAzureSubscriptionId] = useState("");
  const [azureResourceGroup, setAzureResourceGroup] = useState("");
  // AVD metadata region. Immutable per host pool once created and it fixes where
  // AVD service metadata lives, so it is collected up front rather than defaulted.
  const [azureLocation, setAzureLocation] = useState("");

  // Common state
  const [testingConnection, setTestingConnection] = useState(false);
  const [testResult, setTestResult] = useState<"success" | "error" | null>(
    null
  );

  // MFA state
  const { data: sessionData } = useSession();
  const settingsRouter = useRouter();
  const isAdmin = (sessionData as any)?.orgRole === "admin";
  const [mfaStatus, setMfaStatus] = useState<{ enrolled: boolean; remainingCodes: number } | null>(null);
  const [mfaLoading, setMfaLoading] = useState(true);
  const [showDisableMfa, setShowDisableMfa] = useState(false);
  const [disableCode, setDisableCode] = useState("");
  const [disableError, setDisableError] = useState("");
  const [disableLoading, setDisableLoading] = useState(false);
  const [mfaRequiredToggle, setMfaRequiredToggle] = useState(false);
  const [mfaRequiredSaving, setMfaRequiredSaving] = useState(false);

  useEffect(() => {
    fetch("/api/auth/mfa/status")
      .then((r) => r.json())
      .then((d) => {
        setMfaStatus(d);
        setMfaLoading(false);
      })
      .catch(() => setMfaLoading(false));
  }, []);

  // Load workspace mfaRequired setting from session
  useEffect(() => {
    setMfaRequiredToggle((sessionData as any)?.mfaRequired === true);
  }, [sessionData]);

  const handleDisableMfa = async () => {
    setDisableError("");
    setDisableLoading(true);
    try {
      const res = await fetch("/api/auth/mfa/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: disableCode.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setDisableError(data.error || "Failed to disable MFA");
        return;
      }
      setMfaStatus({ enrolled: false, remainingCodes: 0 });
      setShowDisableMfa(false);
      setDisableCode("");
    } catch {
      setDisableError("Something went wrong");
    } finally {
      setDisableLoading(false);
    }
  };

  const handleToggleMfaRequired = async (checked: boolean) => {
    setMfaRequiredSaving(true);
    try {
      await fetch("/api/workspace/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mfaRequired: checked }),
      });
      setMfaRequiredToggle(checked);
    } catch {
      // revert on failure
      setMfaRequiredToggle(!checked);
    } finally {
      setMfaRequiredSaving(false);
    }
  };

  const handleTestConnection = async () => {
    if (!selectedProvider) return;

    setTestingConnection(true);
    setTestResult(null);

    try {
      let config: Record<string, unknown> = {};
      if (selectedProvider === "aws-workspaces") {
        config = { region: awsRegion, accessKeyId: awsAccessKeyId, secretAccessKey: awsSecretAccessKey };
      } else if (selectedProvider === "azure-avd") {
        // This form is the service-principal path: it collects the customer's own
        // app-registration credentials. The Lighthouse path has no credentials at
        // all and gets its own connect flow, so authMode is stated explicitly
        // rather than left to a default.
        config = { authMode: "service-principal", tenantId: azureTenantId, clientId: azureClientId, clientSecret: azureClientSecret, subscriptionId: azureSubscriptionId, resourceGroup: azureResourceGroup, location: azureLocation };
      }

      const res = await fetch("/api/desktops/connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerType: selectedProvider, config }),
      });
      const data = await res.json();
      setTestResult(data.success ? "success" : "error");
    } catch {
      setTestResult("error");
    } finally {
      setTestingConnection(false);
    }
  };

  const handleSaveConnection = async () => {
    if (!selectedProvider) return;

    let config: Record<string, unknown> = {};
    if (selectedProvider === "aws-workspaces") {
      config = { region: awsRegion, accessKeyId: awsAccessKeyId, secretAccessKey: awsSecretAccessKey };
    } else if (selectedProvider === "azure-avd") {
      config = { tenantId: azureTenantId, clientId: azureClientId, clientSecret: azureClientSecret, subscriptionId: azureSubscriptionId, resourceGroup: azureResourceGroup, location: azureLocation };
    }

    try {
      await fetch("/api/desktops/connection", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerType: selectedProvider, config }),
      });
      // Reload the page to refresh capabilities
      window.location.reload();
    } catch {
      // Error logged server-side
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description="Configure your desktop provider connection"
      />

      {/* Tabs */}
      <div className="flex gap-1 rounded-lg bg-muted p-1 w-fit">
        {isAdmin && (
          <button
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === "members"
                ? "bg-card text-card-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setActiveTab("members")}
          >
            <Users className="h-3.5 w-3.5" />
            Members
          </button>
        )}
        <button
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
            activeTab === "connection"
              ? "bg-card text-card-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => setActiveTab("connection")}
        >
          <Plug className="h-3.5 w-3.5" />
          Connection
        </button>
        <button
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
            activeTab === "security"
              ? "bg-card text-card-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => setActiveTab("security")}
        >
          <Shield className="h-3.5 w-3.5" />
          Security
        </button>
      </div>

      {/* Connection tab */}
      {activeTab === "connection" && (
        <div className="space-y-6">
          {/* Relay endpoints — the DMZ tunnel paths clients switch between (admin only). */}
          {isAdmin && <RelaysSection />}

          {/* Thin clients allowed to open relay sessions (admin only). */}
          {isAdmin && <DeviceTokensSection />}
          {isAdmin && <MachineKeysSection />}

          {/* Provider picker (only show if not configured) */}
          {!isConfigured && !selectedProvider && (
            <div className="space-y-4">
              <h3 className="text-sm font-semibold text-foreground">
                Choose your desktop provider
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                {PROVIDER_OPTIONS.map((opt) => {
                  const Icon = opt.icon;
                  return (
                    <button
                      key={opt.type}
                      className="flex flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center hover:border-teal hover:bg-teal/5 transition-colors"
                      onClick={() => setSelectedProvider(opt.type)}
                    >
                      <Icon className="h-8 w-8 text-teal" />
                      <div>
                        <p className="text-sm font-semibold text-card-foreground">
                          {opt.label}
                        </p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {opt.description}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Onboarding hint — only while picking/configuring a provider. The old
              "Connected via …" green banner was removed as noise. */}
          {selectedProvider && !isConfigured && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
              <Circle className="h-3 w-3 fill-current text-amber-500" />
              <span className="text-amber-700 dark:text-amber-400">
                {`Configure your ${PROVIDER_OPTIONS.find((p) => p.type === selectedProvider)?.label ?? "provider"} connection below`}
              </span>
              <button
                className="ml-auto text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setSelectedProvider(null)}
              >
                Change provider
              </button>
            </div>
          )}

          {(selectedProvider === "aws-workspaces" || currentProvider === "aws-workspaces") && (
            <div className="rounded-xl border border-border bg-card p-6">
              <h3 className="text-sm font-semibold text-card-foreground mb-4">
                AWS WorkSpaces Connection
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    AWS Region
                  </label>
                  <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="us-east-1" value={awsRegion} onChange={(e) => setAwsRegion(e.target.value)} maxLength={50} />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Access Key ID
                  </label>
                  <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="AKIA..." value={awsAccessKeyId} onChange={(e) => setAwsAccessKeyId(e.target.value)} maxLength={128} />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Secret Access Key
                  </label>
                  <input type="password" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="Enter secret key" value={awsSecretAccessKey} onChange={(e) => setAwsSecretAccessKey(e.target.value)} maxLength={256} />
                </div>
              </div>
              {renderTestResult()}
              {renderActions(!awsRegion.trim() || !awsAccessKeyId.trim() || !awsSecretAccessKey.trim())}
            </div>
          )}

          {(selectedProvider === "azure-avd" || currentProvider === "azure-avd") && (
            <div className="rounded-xl border border-border bg-card p-6">
              <h3 className="text-sm font-semibold text-card-foreground mb-4">
                Azure Virtual Desktop Connection
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Tenant ID
                  </label>
                  <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="xxxxxxxx-xxxx-..." value={azureTenantId} onChange={(e) => setAzureTenantId(e.target.value)} maxLength={100} />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Client ID
                  </label>
                  <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="xxxxxxxx-xxxx-..." value={azureClientId} onChange={(e) => setAzureClientId(e.target.value)} maxLength={100} />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Client Secret
                  </label>
                  <input type="password" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="Enter client secret" value={azureClientSecret} onChange={(e) => setAzureClientSecret(e.target.value)} maxLength={256} />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Subscription ID
                  </label>
                  <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="xxxxxxxx-xxxx-..." value={azureSubscriptionId} onChange={(e) => setAzureSubscriptionId(e.target.value)} maxLength={100} />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    Resource Group
                  </label>
                  <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="my-avd-rg" value={azureResourceGroup} onChange={(e) => setAzureResourceGroup(e.target.value)} maxLength={90} />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-muted-foreground mb-1">
                    AVD Region
                  </label>
                  <input type="text" className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring" placeholder="eastus" value={azureLocation} onChange={(e) => setAzureLocation(e.target.value.toLowerCase())} maxLength={40} />
                  <p className="mt-1 text-xs text-muted-foreground">
                    Where AVD stores service metadata. Session host VMs can run elsewhere.
                    Cannot be changed after a host pool is created.
                  </p>
                </div>
              </div>
              {renderTestResult()}
              {renderActions(!azureTenantId.trim() || !azureClientId.trim() || !azureClientSecret.trim() || !azureSubscriptionId.trim() || !azureResourceGroup.trim() || !azureLocation.trim())}
            </div>
          )}
        </div>
      )}

      {/* Security tab */}
      {activeTab === "security" && (
        <div className="space-y-6">
          {/* MFA Status Card */}
          <div className="rounded-xl border border-border bg-card p-6">
            <h3 className="text-sm font-semibold text-card-foreground mb-4 flex items-center gap-2">
              {mfaStatus?.enrolled ? (
                <ShieldCheck className="h-4 w-4 text-emerald-500" />
              ) : (
                <ShieldOff className="h-4 w-4 text-muted-foreground" />
              )}
              Two-Factor Authentication (TOTP)
            </h3>

            {mfaLoading ? (
              <div className="flex items-center justify-center py-8">
                <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
              </div>
            ) : mfaStatus?.enrolled ? (
              <>
                <div className="flex items-center gap-2 rounded-lg bg-emerald-50 dark:bg-emerald-500/10 p-3 text-sm mb-4">
                  <CheckCircle className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <span className="text-emerald-700 dark:text-emerald-400">
                    MFA is enabled on your account
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs text-muted-foreground">Recovery codes remaining</p>
                    <p className={cn(
                      "text-sm font-medium",
                      (mfaStatus.remainingCodes ?? 0) <= 2
                        ? "text-red-600 dark:text-red-400"
                        : "text-foreground"
                    )}>
                      {mfaStatus.remainingCodes} of 10
                    </p>
                  </div>
                  <button
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 dark:border-red-500/30 px-3 py-2 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
                    onClick={() => setShowDisableMfa(true)}
                  >
                    Disable MFA
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="text-sm text-muted-foreground mb-4">
                  Add an extra layer of security by requiring a code from your
                  authenticator app when signing in.
                </p>
                <button
                  className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
                  onClick={() => settingsRouter.push("/auth/mfa-setup")}
                >
                  <Shield className="h-3.5 w-3.5" />
                  Enable MFA
                </button>
              </>
            )}
          </div>

          {/* Workspace admin: require MFA for all members */}
          {isAdmin && (
            <div className="rounded-xl border border-border bg-card p-6">
              <h3 className="text-sm font-semibold text-card-foreground mb-2">
                Workspace MFA Policy
              </h3>
              <p className="text-xs text-muted-foreground mb-4">
                When enabled, all workspace members must set up MFA before accessing the dashboard.
              </p>
              <label className="flex items-center gap-3 cursor-pointer">
                <button
                  role="switch"
                  aria-checked={mfaRequiredToggle}
                  disabled={mfaRequiredSaving}
                  onClick={() => handleToggleMfaRequired(!mfaRequiredToggle)}
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors disabled:opacity-50",
                    mfaRequiredToggle ? "bg-teal" : "bg-muted"
                  )}
                >
                  <span
                    className={cn(
                      "pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm ring-0 transition-transform",
                      mfaRequiredToggle ? "translate-x-4" : "translate-x-0"
                    )}
                  />
                </button>
                <span className="text-sm text-foreground">
                  Require MFA for all workspace members
                </span>
              </label>
            </div>
          )}
        </div>
      )}

      {/* Members tab (admin) */}
      {activeTab === "members" && isAdmin && <MembersTab isAdmin={isAdmin} />}

      {/* Disable MFA Dialog */}
      {showDisableMfa && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/60" onClick={() => { setShowDisableMfa(false); setDisableCode(""); setDisableError(""); }} />
          <div className="relative z-10 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg mx-4">
            <h3 className="text-lg font-semibold text-card-foreground">Disable MFA</h3>
            <p className="mt-2 text-sm text-muted-foreground">
              Enter your current authenticator code to confirm disabling MFA.
            </p>
            <input
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={disableCode}
              onChange={(e) => { setDisableCode(e.target.value.replace(/\D/g, "")); setDisableError(""); }}
              onKeyDown={(e) => { if (e.key === "Enter" && disableCode.length === 6) handleDisableMfa(); }}
              placeholder="000000"
              className="mt-3 w-full rounded-lg border border-input bg-background px-3 py-3 text-center text-xl font-mono tracking-[0.3em] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              autoFocus
            />
            {disableError && (
              <p className="mt-2 text-sm text-red-600 dark:text-red-400">{disableError}</p>
            )}
            <div className="mt-4 flex items-center justify-end gap-3">
              <button
                className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
                onClick={() => { setShowDisableMfa(false); setDisableCode(""); setDisableError(""); }}
              >
                Cancel
              </button>
              <button
                className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 transition-colors disabled:opacity-50"
                disabled={disableLoading || disableCode.length !== 6}
                onClick={handleDisableMfa}
              >
                {disableLoading ? "Disabling..." : "Disable MFA"}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );

  // --- Shared render helpers ---

  function renderTestResult() {
    if (!testResult) return null;
    return (
      <div
        className={cn(
          "mt-4 flex items-center gap-2 rounded-lg p-3 text-sm",
          testResult === "success"
            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400"
            : "bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-400"
        )}
      >
        {testResult === "success" ? (
          <>
            <CheckCircle className="h-4 w-4" />
            Connection successful!
          </>
        ) : (
          <>
            <AlertTriangle className="h-4 w-4" />
            Connection failed. Please check your configuration.
          </>
        )}
      </div>
    );
  }

  function renderActions(disabled: boolean) {
    return (
      <div className="mt-6 flex items-center gap-3">
        <button
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-xs font-medium text-card-foreground hover:bg-muted transition-colors disabled:opacity-50"
          onClick={handleTestConnection}
          disabled={testingConnection || disabled}
        >
          <TestTube className="h-3.5 w-3.5" />
          {testingConnection ? "Testing..." : "Test Connection"}
        </button>
        <button
          className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
          disabled={disabled}
          onClick={handleSaveConnection}
        >
          <Save className="h-3.5 w-3.5" />
          Save Connection
        </button>
      </div>
    );
  }
}
