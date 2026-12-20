"use client";

import { useState } from "react";
import { CheckCircle2, XCircle, Loader2, ChevronDown, ChevronRight } from "lucide-react";

/**
 * Azure Virtual Desktop connection form.
 *
 * Shared by the first-run setup wizard and the Settings > Connection tab so the
 * field list, validation and copy live in exactly one place.
 *
 * This is the SERVICE-PRINCIPAL path: the customer (or we, acting as their IT)
 * create an app registration and we store its secret. The Lighthouse path stores
 * no credential at all and gets its own flow — see azure-auth.ts.
 */

const INPUT_CLASS =
  "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring";

const LABEL_CLASS = "block text-xs font-medium text-muted-foreground mb-1";

interface AzureConnectionFormProps {
  /** Called after the connection saves successfully. */
  onSaved?: () => void;
  /** Overrides the save button label. */
  saveLabel?: string;
  /** Show the collapsible "how to get these values" helper. */
  showSetupHelp?: boolean;
}

export function AzureConnectionForm({
  onSaved,
  saveLabel = "Save connection",
  showSetupHelp = false,
}: AzureConnectionFormProps) {
  const [tenantId, setTenantId] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [subscriptionId, setSubscriptionId] = useState("");
  const [resourceGroup, setResourceGroup] = useState("");
  const [location, setLocation] = useState("");

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<"success" | "error" | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);

  const incomplete =
    !tenantId.trim() ||
    !clientId.trim() ||
    !clientSecret.trim() ||
    !subscriptionId.trim() ||
    !resourceGroup.trim() ||
    !location.trim();

  function buildConfig() {
    return {
      // Stated explicitly rather than defaulted — the provider treats an absent
      // authMode as Lighthouse, which would ignore these credentials entirely.
      authMode: "service-principal",
      tenantId: tenantId.trim(),
      clientId: clientId.trim(),
      clientSecret: clientSecret.trim(),
      subscriptionId: subscriptionId.trim(),
      resourceGroup: resourceGroup.trim(),
      location: location.trim(),
    };
  }

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setSaveError(null);
    try {
      const res = await fetch("/api/desktops/connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerType: "azure-avd", config: buildConfig() }),
      });
      const data = await res.json();
      setTestResult(data.success ? "success" : "error");
    } catch {
      setTestResult("error");
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch("/api/desktops/connection", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerType: "azure-avd", config: buildConfig() }),
      });
      if (!res.ok) {
        // Server messages here are validation-level and safe to surface; anything
        // deeper is already generic by the time it reaches us.
        const data = await res.json().catch(() => ({}));
        setSaveError(data.error ?? "Could not save the connection.");
        return;
      }
      onSaved?.();
    } catch {
      setSaveError("Could not save the connection.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className={LABEL_CLASS}>Directory (tenant) ID</label>
          <input
            type="text"
            className={INPUT_CLASS}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            value={tenantId}
            onChange={(e) => setTenantId(e.target.value)}
            maxLength={100}
          />
        </div>
        <div>
          <label className={LABEL_CLASS}>Application (client) ID</label>
          <input
            type="text"
            className={INPUT_CLASS}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            maxLength={100}
          />
        </div>
        <div className="sm:col-span-2">
          <label className={LABEL_CLASS}>Client secret</label>
          <input
            type="password"
            className={INPUT_CLASS}
            placeholder="Client secret value"
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            maxLength={256}
          />
        </div>
        <div>
          <label className={LABEL_CLASS}>Subscription ID</label>
          <input
            type="text"
            className={INPUT_CLASS}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            value={subscriptionId}
            onChange={(e) => setSubscriptionId(e.target.value)}
            maxLength={100}
          />
        </div>
        <div>
          <label className={LABEL_CLASS}>Resource group</label>
          <input
            type="text"
            className={INPUT_CLASS}
            placeholder="rg-avd"
            value={resourceGroup}
            onChange={(e) => setResourceGroup(e.target.value)}
            maxLength={90}
          />
        </div>
        <div className="sm:col-span-2">
          <label className={LABEL_CLASS}>AVD region</label>
          <input
            type="text"
            className={INPUT_CLASS}
            placeholder="eastus"
            value={location}
            onChange={(e) => setLocation(e.target.value.toLowerCase())}
            maxLength={40}
          />
          <p className="mt-1 text-xs text-muted-foreground">
            Where AVD stores service metadata. Session host VMs can run in a different
            region. This cannot be changed once a host pool exists.
          </p>
        </div>
      </div>

      {showSetupHelp && (
        <div className="rounded-lg border border-border bg-muted/40 p-3">
          <button
            type="button"
            className="flex w-full items-center gap-1.5 text-xs font-medium text-foreground"
            onClick={() => setHelpOpen((v) => !v)}
          >
            {helpOpen ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            Where do these values come from?
          </button>
          {helpOpen && (
            <div className="mt-2 space-y-2 text-xs text-muted-foreground">
              <p>
                Create an app registration in the tenant, then grant it two roles scoped to
                the resource group only &mdash; never the whole subscription.
              </p>
              <pre className="overflow-x-auto rounded bg-background p-2 text-[11px] leading-relaxed">
{`APP=$(az ad app create --display-name "desktopark-avd" --query appId -o tsv)
az ad sp create --id $APP
az ad app credential reset --id $APP --query password -o tsv

SCOPE=/subscriptions/<sub-id>/resourceGroups/<rg>
az role assignment create --assignee $APP \\
  --role "Desktop Virtualization Contributor" --scope $SCOPE
az role assignment create --assignee $APP \\
  --role "Virtual Machine Contributor" --scope $SCOPE`}
              </pre>
              <p>
                Tenant ID and subscription ID come from{" "}
                <span className="font-mono">az account show</span>.
              </p>
            </div>
          )}
        </div>
      )}

      {testResult === "success" && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-400">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          Connection successful.
        </div>
      )}
      {testResult === "error" && (
        <div className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
          <XCircle className="h-4 w-4 shrink-0" />
          Could not connect. Check the credentials and that the app registration has a role
          on that resource group.
        </div>
      )}
      {saveError && (
        <div className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
          <XCircle className="h-4 w-4 shrink-0" />
          {saveError}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg border border-input px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          onClick={handleTest}
          disabled={incomplete || testing || saving}
        >
          {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Test connection
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-teal/90 disabled:opacity-50"
          onClick={handleSave}
          disabled={incomplete || testing || saving}
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {saveLabel}
        </button>
      </div>
    </div>
  );
}
