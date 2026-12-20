import { Segmented, Toggle } from "@/components/launcher-form";
import { OPENH264_ATTRIBUTION, RESOLUTION_OPTIONS, type LauncherPrefs } from "@/lib/config";
import { IS_ANDROID } from "@/lib/platform";

/** The OpenH264 on/off control. Cisco's binary license requires that the user can
 *  disable and re-enable the Cisco binary, with OPENH264_ATTRIBUTION shown wherever
 *  that control lives — so the toggle and the attribution always render together.
 *  Off = the client neither downloads nor loads it (src-tauri/src/openh264.rs). */
export function OpenH264Toggle({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  // The Android build ships no H.264 at all (no OpenH264), so there is nothing to toggle.
  if (IS_ANDROID) return null;
  return (
    <div className="flex flex-col gap-1">
      <Toggle
        label="H.264 codec (OpenH264)"
        checked={checked}
        onChange={onChange}
        disabled={disabled}
      />
      <p className="text-xs text-muted-foreground">{OPENH264_ATTRIBUTION}</p>
    </div>
  );
}

// ============================================================================
// SessionPrefs — the display knobs for a POOL session.
//
// A deliberately small subset of what the manual Direct/Relay launcher exposes:
// resolution, multi-monitor and the perf HUD — the ones an end user can answer
// sensibly. Codec and network are NOT offered: pool sessions are pinned to
// H.264 with a fixed network profile at launch (see pool-list.tsx), because a
// per-device knob for either just produces sessions that are quietly worse.
// Pool mode is meant to be pick-a-pool-and-go, not a settings screen.
//
// Built from the SAME primitives and option lists as the manual launcher
// (Segmented, Toggle, RESOLUTION_OPTIONS), so the two can never drift into
// offering different labels for the same thing. The manual launcher keeps its
// full set of knobs — it is the admin/debug path.
// ============================================================================

export function SessionPrefs({
  prefs,
  onPrefs,
  disabled,
}: {
  prefs: LauncherPrefs;
  onPrefs: (p: LauncherPrefs) => void;
  disabled?: boolean;
}) {
  const set = <K extends keyof LauncherPrefs>(key: K, value: LauncherPrefs[K]) =>
    onPrefs({ ...prefs, [key]: value });

  return (
    <div className="ark-card mb-3 border border-border bg-card p-4 shadow-[var(--shadow-sm)]">
      <h3 className="ark-eyebrow mb-3">Display options</h3>
      <div className="flex flex-col gap-3">
        {/* Windowed resolution only — Use-all-monitors derives its size from the
            monitors, so the picker is greyed out while it's on (same rule as the
            manual launcher). */}
        <Segmented
          label="Resolution"
          value={prefs.resolution}
          options={RESOLUTION_OPTIONS}
          onChange={(v) => set("resolution", v)}
          disabled={disabled || prefs.multimon}
        />
        <Toggle
          label="Use all monitors"
          checked={prefs.multimon}
          onChange={(v) => set("multimon", v)}
          disabled={disabled}
        />
        <Toggle
          label="Show metrics (top-left)"
          checked={prefs.showMetrics}
          onChange={(v) => set("showMetrics", v)}
          disabled={disabled}
        />
        <OpenH264Toggle
          checked={prefs.openh264}
          onChange={(v) => set("openh264", v)}
          disabled={disabled}
        />
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        Applies to the next session you start. Saved on this device.
      </p>
    </div>
  );
}
