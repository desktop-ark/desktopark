import { useEffect, useState } from "react";
import { useRelays } from "@/hooks/use-relays";
import { loadRelaySelection, saveRelaySelection } from "@/lib/storage";

interface RelaySelectorProps {
  disabled?: boolean;
  /** Pools mode: a relay is optional (LAN-only installs dial desktops directly), so
   *  a workspace without one shows nothing instead of the "no relay" notice. */
  relayOptional?: boolean;
}

/**
 * Dropdown to choose which relay endpoint (East / West / backup) this session
 * tunnels through. The native client always picks an EXPLICIT relay — there is
 * no "auto/default" option, because with multiple environments a silent default
 * could dial the wrong place. The choice is persisted and read at connect time by
 * both mint paths; the server re-validates it belongs to the active workspace.
 *
 * Shows a plain notice when the workspace has no relay configured.
 */
export function RelaySelector({ disabled, relayOptional = false }: RelaySelectorProps) {
  const { data: relays } = useRelays();
  const [selected, setSelected] = useState<string>(() => loadRelaySelection() ?? "");

  // Keep an explicit, valid selection: adopt the saved one, else pre-select the
  // first relay (highest priority) and persist it. No "auto".
  useEffect(() => {
    if (!relays || relays.length === 0) return;
    const saved = loadRelaySelection();
    if (saved && relays.some((r) => r.id === saved)) {
      setSelected(saved);
    } else {
      saveRelaySelection(relays[0].id);
      setSelected(relays[0].id);
    }
  }, [relays]);

  if (!relays) return null; // still loading

  if (relays.length === 0) {
    if (relayOptional) return null;
    return (
      <div className="flex flex-col gap-1">
        <h3 className="ark-eyebrow">Relay</h3>
        <p className="text-xs text-muted-foreground">
          No relay configured for this workspace — ask an admin to add one in Settings &rarr; Connection.
        </p>
      </div>
    );
  }

  const onChange = (v: string) => {
    setSelected(v);
    saveRelaySelection(v);
  };

  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="ark-eyebrow">Relay</h3>
      <select
        value={selected || relays[0].id}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="ark-input"
      >
        {relays.map((r) => (
          <option key={r.id} value={r.id}>
            {r.label}
            {r.region ? ` — ${r.region}` : ""}
          </option>
        ))}
      </select>
    </div>
  );
}
