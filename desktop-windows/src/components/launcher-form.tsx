import { type KeyboardEvent, useState } from "react";
import {
  LauncherPrefs,
  SegOption,
  CODEC_OPTIONS,
  PERF_OPTIONS,
  RESOLUTION_OPTIONS,
} from "@/lib/config";
import {
  validateHost,
  validateRdpUsername,
  validateRdpPassword,
} from "@/lib/validation";
import { cn } from "@/lib/utils";

// ── Segmented pill control (Codec / Performance) ────────────────────────────
interface SegmentedProps<T extends string> {
  /** Optional inline label. Omit for a full-width control (label elsewhere). */
  label?: string;
  value: T;
  options: SegOption<T>[];
  onChange: (v: T) => void;
  disabled?: boolean;
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: SegmentedProps<T>) {
  return (
    <div className="flex items-center gap-3">
      {label && <span className="ark-label w-24 shrink-0">{label}</span>}
      <div className="flex flex-1 gap-0.5 rounded-[var(--r-md)] border border-border bg-[var(--surface-2)] p-0.5">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            disabled={disabled}
            onClick={() => onChange(o.value)}
            title={o.hint}
            className={cn(
              "flex-1 rounded-[calc(var(--r-md)-3px)] px-2 py-1.5 text-xs font-semibold transition-colors disabled:opacity-50",
              value === o.value
                ? "bg-primary text-primary-foreground shadow-[var(--shadow-sm)]"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Porthole-lever toggle ───────────────────────────────────────────────────
interface ToggleProps {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}

export function Toggle({ label, checked, onChange, disabled }: ToggleProps) {
  return (
    <label className="ark-toggle gap-2.5 text-sm text-foreground">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="ark-toggle__track" />
      {label}
    </label>
  );
}

// ── The launcher form ───────────────────────────────────────────────────────
interface LauncherFormProps {
  host: string;
  onHost: (v: string) => void;
  username: string;
  password: string;
  onUsername: (v: string) => void;
  onPassword: (v: string) => void;
  prefs: LauncherPrefs;
  onPrefs: (p: LauncherPrefs) => void;
  onConnect: () => void;
  connecting: boolean;
  disabled?: boolean;
  status?: string | null;
  statusIsError?: boolean;
}

export function LauncherForm({
  host,
  onHost,
  username,
  password,
  onUsername,
  onPassword,
  prefs,
  onPrefs,
  onConnect,
  connecting,
  disabled,
  status,
  statusIsError,
}: LauncherFormProps) {
  const set = <K extends keyof LauncherPrefs>(key: K, value: LauncherPrefs[K]) =>
    onPrefs({ ...prefs, [key]: value });

  // Per-field validation with touched-state: an error only appears once the user
  // has interacted with a field (or attempts to connect). The backend re-validates
  // everything regardless — these client checks are a UX nicety, not trust.
  const [touched, setTouched] = useState({ host: false, username: false, password: false });
  const touch = (f: "host" | "username" | "password") =>
    setTouched((t) => ({ ...t, [f]: true }));

  const hostCheck = validateHost(host);
  const userCheck = validateRdpUsername(username);
  const passCheck = validateRdpPassword(password);

  // Gate the connect on client-side validity. Without this, Connect fired even
  // with an empty password: the relay path would round-trip to /api/tunnel/connect,
  // mint a tunnel token and RESERVE a session slot, only for sdl-freerdp to fail
  // the handshake a moment later. Invalid input must never reach the server.
  // (The backend re-validates everything regardless — this is not the trust
  // boundary, just a wasted-request guard.)
  const submit = () => {
    setTouched({ host: true, username: true, password: true });
    if (!hostCheck.valid || !userCheck.valid || !passCheck.valid) return;
    onConnect();
  };

  const submitOnEnter = (e: KeyboardEvent) => {
    if (e.key === "Enter") submit();
  };

  return (
    <div className="flex flex-col gap-3">
      {/* Target + credentials */}
      <div className="ark-card border border-border bg-card p-4 shadow-[var(--shadow-sm)]">
        <div className="flex flex-col gap-3">
          <div>
            <label className="ark-label" htmlFor="host">
              Host / IP
            </label>
            <input
              id="host"
              className={cn(
                "ark-input mt-1.5 font-mono",
                touched.host && !hostCheck.valid && "border-danger ring-1 ring-danger"
              )}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={host}
              placeholder="10.0.0.5"
              disabled={connecting}
              aria-invalid={touched.host && !hostCheck.valid}
              onChange={(e) => onHost(e.target.value)}
              onBlur={() => touch("host")}
              onKeyDown={submitOnEnter}
            />
            {touched.host && !hostCheck.valid && (
              <p className="mt-1 text-xs text-danger">{hostCheck.error}</p>
            )}
          </div>
          <div>
            <label className="ark-label" htmlFor="username">
              Username
            </label>
            <input
              id="username"
              className={cn(
                "ark-input mt-1.5",
                touched.username && !userCheck.valid && "border-danger ring-1 ring-danger"
              )}
              autoComplete="username"
              spellCheck={false}
              value={username}
              placeholder="user"
              disabled={connecting}
              aria-invalid={touched.username && !userCheck.valid}
              onChange={(e) => onUsername(e.target.value)}
              onBlur={() => touch("username")}
              onKeyDown={submitOnEnter}
            />
            {touched.username && !userCheck.valid && (
              <p className="mt-1 text-xs text-danger">{userCheck.error}</p>
            )}
          </div>
          <div>
            <label className="ark-label" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              type="password"
              className={cn(
                "ark-input mt-1.5",
                touched.password && !passCheck.valid && "border-danger ring-1 ring-danger"
              )}
              autoComplete="current-password"
              value={password}
              placeholder="••••••••"
              disabled={connecting}
              aria-invalid={touched.password && !passCheck.valid}
              onChange={(e) => onPassword(e.target.value)}
              onBlur={() => touch("password")}
              onKeyDown={submitOnEnter}
            />
            {touched.password && !passCheck.valid && (
              <p className="mt-1 text-xs text-danger">{passCheck.error}</p>
            )}
          </div>
        </div>
      </div>

      {/* Display / codec options. (Sizing control is intentionally hidden — the
          backend still honours prefs.sizing; default is the leanest setting.)
          Manual Direct/Relay sessions only — the Pools flow deliberately exposes
          none of this and runs on DEFAULT_PREFS. */}
      <div className="ark-card border border-border bg-card p-4 shadow-[var(--shadow-sm)]">
        <div className="flex flex-col gap-3">
          <Segmented
            label="Codec"
            value={prefs.codec}
            options={CODEC_OPTIONS}
            onChange={(v) => set("codec", v)}
            disabled={connecting}
          />
          <Segmented
            label="Performance"
            value={prefs.perf}
            options={PERF_OPTIONS}
            onChange={(v) => set("perf", v)}
            disabled={connecting}
          />
          {/* Windowed resolution only — Fullscreen/multimon derive size from the
              monitor(s), so the picker is greyed out when either is on. */}
          <Segmented
            label="Resolution"
            value={prefs.resolution}
            options={RESOLUTION_OPTIONS}
            onChange={(v) => set("resolution", v)}
            disabled={connecting || prefs.fullscreen || prefs.multimon}
          />
          <div className="mt-1 flex flex-col gap-2">
            <Toggle
              label="Fullscreen"
              checked={prefs.fullscreen}
              onChange={(v) => set("fullscreen", v)}
              disabled={connecting || prefs.multimon}
            />
            <Toggle
              label="Use all monitors"
              checked={prefs.multimon}
              onChange={(v) => set("multimon", v)}
              disabled={connecting}
            />
          </div>
        </div>
      </div>

      {/* Connect */}
      <button
        type="button"
        className="ark-btn ark-btn--primary mt-1 w-full"
        onClick={submit}
        disabled={connecting || disabled}
      >
        {connecting ? (
          <>
            <span className="ark-spinner ark-spinner--sm" />
            Connecting…
          </>
        ) : (
          "Connect"
        )}
      </button>

      {status && (
        <p
          className={cn(
            "text-center text-sm",
            statusIsError ? "text-danger" : "text-muted-foreground"
          )}
        >
          {status}
        </p>
      )}
    </div>
  );
}
