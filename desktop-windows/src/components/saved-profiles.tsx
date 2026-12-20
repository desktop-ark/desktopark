import { useState } from "react";
import { Loader2, Plus, Save, Trash2 } from "lucide-react";
import {
  LauncherPrefs,
  Profile,
  ConnectionMode,
  MAX_PROFILES,
  PROFILE_ALIAS_MAX_LENGTH,
} from "@/lib/config";
import { useProfiles } from "@/hooks/use-profiles";
import { validateProfileAlias, validateHost } from "@/lib/validation";
import { cn } from "@/lib/utils";

interface SavedProfilesProps {
  /** Live form values so "Save" captures what's currently entered. */
  currentConnectionMode: ConnectionMode;
  currentHost: string;
  currentPort: number;
  currentUsername: string;
  currentPrefs: LauncherPrefs;
  /** Fill the connect form from a chosen profile. */
  onLoad: (profile: Profile) => void;
}

/**
 * Named connection presets, persisted SERVER-SIDE (see use-profiles) so they
 * follow the user across devices and reinstalls instead of living in this
 * machine's localStorage. A profile stores the target (host/port) + username +
 * display prefs — never a password.
 */
export function SavedProfiles({
  currentConnectionMode,
  currentHost,
  currentPort,
  currentUsername,
  currentPrefs,
  onLoad,
}: SavedProfilesProps) {
  const { profiles, isLoading, loadError, saveProfile, deleteProfile, isSaving } =
    useProfiles();
  const [alias, setAlias] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [actionError, setActionError] = useState("");

  function handleLoad(p: Profile) {
    onLoad(p);
    setSelectedId(p.id);
    setAlias(p.alias);
  }

  function handleNew() {
    setSelectedId("");
    setAlias("");
  }

  async function handleSave() {
    setActionError("");
    const name = alias.trim() || currentHost.trim() || currentUsername.trim() || "Profile";
    const profile: Profile = {
      id: selectedId || crypto.randomUUID(),
      alias: name,
      connectionMode: currentConnectionMode,
      host: currentHost.trim(),
      port: currentPort,
      username: currentUsername.trim(),
      prefs: currentPrefs,
    };
    try {
      await saveProfile(profile);
      setSelectedId(profile.id);
    } catch {
      // Real cause is logged by the API layer; the user gets a generic message.
      setActionError("Couldn't save that profile. Please try again.");
    }
  }

  async function handleDelete(id: string) {
    setActionError("");
    if (selectedId === id) setSelectedId("");
    try {
      await deleteProfile(id);
    } catch {
      setActionError("Couldn't remove that profile. Please try again.");
    }
  }

  const aliasCheck = validateProfileAlias(alias);
  // A profile without a target is useless on both Direct and Relay, and the
  // server requires a non-empty host — so gate on it here rather than letting
  // the save round-trip and fail.
  const hostCheck = validateHost(currentHost);
  const atCap = !selectedId && profiles.length >= MAX_PROFILES;
  const canSave = hostCheck.valid && !atCap && aliasCheck.valid && !isSaving;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Sub-header: New */}
      <div className="flex items-center justify-end px-1 pb-2">
        <button
          type="button"
          onClick={handleNew}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-ocean/10 hover:text-ocean"
          title="Start a new profile"
        >
          <Plus className="h-3.5 w-3.5" />
          New
        </button>
      </div>

      {/* Profile list (capped height, scrolls) */}
      <div className="max-h-72 min-h-24 flex-1 overflow-y-auto">
        {isLoading ? (
          <div className="flex items-center justify-center py-10">
            <Loader2 className="h-5 w-5 animate-spin text-ocean" />
          </div>
        ) : loadError ? (
          <p className="px-3 py-8 text-center text-sm text-muted-foreground">
            Couldn&apos;t load your saved profiles.
          </p>
        ) : profiles.length > 0 ? (
          <ul className="space-y-1">
            {profiles.map((p) => (
              <li key={p.id}>
                <div
                  className={cn(
                    "group flex items-center justify-between rounded-lg px-3 py-2 transition-colors",
                    selectedId === p.id ? "bg-ocean/10" : "hover:bg-secondary"
                  )}
                >
                  <button
                    type="button"
                    onClick={() => handleLoad(p)}
                    className="min-w-0 flex-1 text-left"
                    title="Click to fill the form"
                  >
                    <span className="block truncate text-sm font-semibold text-card-foreground">
                      {p.alias}
                    </span>
                    <span className="block truncate font-mono text-xs text-muted-foreground">
                      {p.host ? `${p.host}:${p.port}` : "—"}
                      {p.username ? ` · ${p.username}` : ""}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDelete(p.id)}
                    disabled={isSaving}
                    className="ml-2 shrink-0 rounded-lg p-1.5 text-muted-foreground opacity-0 transition-all hover:bg-destructive/10 hover:text-destructive disabled:opacity-30 group-hover:opacity-100"
                    title="Remove profile"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-3 py-8 text-center text-sm text-muted-foreground">
            No saved profiles yet. Fill in the form, name it, then hit “Save”.
          </p>
        )}
      </div>

      {/* Footer: name + save */}
      <div className="mt-3 border-t border-border-soft pt-3">
        <label className="block">
          <span className="ark-label">Profile name</span>
          <input
            type="text"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            placeholder="e.g. Reception PC"
            maxLength={PROFILE_ALIAS_MAX_LENGTH}
            aria-invalid={!aliasCheck.valid}
            className={cn(
              "ark-input mt-1.5",
              !aliasCheck.valid && "border-danger ring-1 ring-danger"
            )}
          />
          {!aliasCheck.valid && (
            <p className="mt-1 text-xs text-danger">{aliasCheck.error}</p>
          )}
        </label>
        <button
          type="button"
          onClick={handleSave}
          disabled={!canSave}
          className="ark-btn ark-btn--secondary ark-btn--sm mt-2 w-full justify-center"
          title={
            atCap
              ? `Maximum ${MAX_PROFILES} profiles reached`
              : !hostCheck.valid
                ? "Enter a host/IP first"
                : "Save the current details"
          }
        >
          {isSaving ? (
            <span className="ark-spinner ark-spinner--sm" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {selectedId ? "Update profile" : "Save profile"}
        </button>
        {actionError && (
          <p className="mt-2 text-center text-[11px] font-medium text-danger">{actionError}</p>
        )}
        <p className="mt-2 text-center text-[11px] text-muted-foreground">
          {atCap ? (
            <span className="text-danger">Limit of {MAX_PROFILES} profiles reached.</span>
          ) : (
            "Passwords are never saved. Profiles sync to your account."
          )}
        </p>
      </div>
    </div>
  );
}
