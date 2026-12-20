import type { CSSProperties, FC } from "react";
import { useEffect, useState } from "react";
import { ArrowRight, Clock, Sun, Sunset, Moon } from "lucide-react";
import "@/lib/ocean-waves";
import { IS_ANDROID } from "@/lib/platform";
import { API_URL_MAX_LENGTH, DEFAULT_API_URL } from "@/lib/config";
import { normalizeServerUrl } from "@/lib/validation";

interface LoginScreenProps {
  /** Starts sign-in against this (already normalized) server address. */
  onLogin: (serverUrl: string) => Promise<void>;
  /** The server last signed in to ("" if none yet) — pre-fills the field. */
  serverUrl: string;
  isAuthenticating: boolean;
  error: string | null;
}

/** "https://desktopark.corp.example.com/x" -> "desktopark.corp.example.com/x" for display. */
function displayServer(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

type Scene = "day" | "dusk" | "night";

// Local-time → scene. Daytime 06:00–17:00, dusk 17:00–20:00, night otherwise.
function sceneForHour(h: number): Scene {
  if (h >= 6 && h < 17) return "day";
  if (h >= 17 && h < 20) return "dusk";
  return "night";
}

// Scene picker options; "auto" follows the clock, the rest pin a scene.
const SCENE_OPTS: { key: Scene | "auto"; label: string; Icon: typeof Sun }[] = [
  { key: "auto", label: "Auto", Icon: Clock },
  { key: "day", label: "Day", Icon: Sun },
  { key: "dusk", label: "Dusk", Icon: Sunset },
  { key: "night", label: "Night", Icon: Moon },
];

// The animated ocean is a framework-agnostic custom element (registered by the
// side-effect import above). Typed as a tiny FC so TSX accepts its attributes.
const OceanWaves = "ocean-waves" as unknown as FC<{
  scene?: string;
  height?: string;
  speed?: string;
  ark?: string;
  view?: string;
  style?: CSSProperties;
}>;

/**
 * Login screen — the DesktopArk wordmark + a fancy cursive "Sign in" blended
 * straight into a live WebGL ocean (no card), ported from the design mock
 * (login-design/). The real sign-in UI (provider buttons, MFA) still lives in the
 * popup window served by the web app at /auth/signin, so we don't duplicate it
 * here. The one thing collected here is WHICH server to sign in to: the
 * published installer is generic, so the user types their DesktopArk's address.
 *
 * NOTE: this screen is deliberately full-bleed dark (the ocean art) regardless of
 * the app's light/dark theme; the card uses fixed colors so it stays legible on
 * the artwork rather than inheriting theme tokens.
 */
export function LoginScreen({ onLogin, serverUrl, isAuthenticating, error }: LoginScreenProps) {
  // Server address: remembered from the last sign-in, else the build's optional
  // default. With neither, the field opens ready to type; once set it collapses
  // to "Server · host · Change" so the ocean stays the hero.
  const initialServer = serverUrl || DEFAULT_API_URL;
  const [server, setServer] = useState(initialServer);
  const [editingServer, setEditingServer] = useState(!initialServer);
  const [serverError, setServerError] = useState<string | null>(null);

  const startSignIn = () => {
    const result = normalizeServerUrl(server);
    if (!result.valid || !result.url) {
      setServerError(result.error ?? "That doesn't look like a server address.");
      setEditingServer(true);
      return;
    }
    setServerError(null);
    setServer(result.url);
    setEditingServer(false);
    void onLogin(result.url);
  };

  // Scene = manual override when set, otherwise auto-derived from local time.
  // The auto value re-checks each minute so it rolls over day→dusk→night while
  // the screen sits open; a manual pick pins it until "Auto" is chosen again.
  const [override, setOverride] = useState<Scene | null>(null);
  const [autoScene, setAutoScene] = useState<Scene>(() => sceneForHour(new Date().getHours()));
  useEffect(() => {
    const id = setInterval(() => setAutoScene(sceneForHour(new Date().getHours())), 60_000);
    return () => clearInterval(id);
  }, []);
  const scene: Scene = override ?? autoScene;
  const activeKey: Scene | "auto" = override ?? "auto";

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        overflow: "hidden",
        background: "#04101c",
        fontFamily: "var(--font-ui)",
      }}
    >
      {/* Scoped styles: card entrance + button buoyancy on hover/active. */}
      <style>{`
        @keyframes ark-fade-in { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
        .login-hero { animation: ark-fade-in 0.8s cubic-bezier(0.22,1,0.36,1) both;
          position: absolute; right: 40px; bottom: 34px; z-index: 2;
          display: flex; flex-direction: column; align-items: flex-end; }
        /* Narrow windows (Android / ChromeOS, small desktop windows): the centered
           footer would sit under "Sign in", so stack it centered above the footer. */
        @media (max-width: 640px) {
          .login-hero { left: 0; right: 0; bottom: 64px; align-items: center; text-align: center; }
        }
        .signin-link { transition: transform 0.2s ease, filter 0.2s ease, text-shadow 0.2s ease; }
        .signin-link:not(:disabled):hover { transform: scale(1.05); filter: brightness(1.1); text-shadow: 0 3px 26px rgba(120,196,255,0.7), 0 1px 3px rgba(0,10,20,0.5); }
        .signin-link:not(:disabled):active { transform: scale(1.0); }
        .signin-link:disabled { cursor: default; opacity: 0.75; }
        .server-input::placeholder { color: rgba(255,255,255,0.4); }
        .server-input:focus { outline: none; border-color: rgba(120,196,255,0.7); box-shadow: 0 0 0 3px rgba(43,147,239,0.25); }
        .server-change { background: none; border: none; padding: 0; cursor: pointer; color: rgba(160,210,255,0.9); font: inherit; text-decoration: underline; text-underline-offset: 2px; }
        .server-change:disabled { cursor: default; opacity: 0.6; }
        @media (prefers-reduced-motion: reduce) { .login-hero { animation: none; } }
      `}</style>

      {/* Animated ocean backdrop */}
      <div style={{ position: "absolute", inset: 0 }}>
        <OceanWaves
          scene={scene}
          height="1"
          speed="1"
          ark="true"
          view="ocean"
          style={{ width: "100%", height: "100%" }}
        />
      </div>

      {/* Top scrim so any titlebar / window controls stay legible */}
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 90,
          background: "linear-gradient(rgba(2,8,16,0.35), rgba(2,8,16,0))",
          pointerEvents: "none",
        }}
      />

      {/* Scene switch — Auto follows local time; Day/Dusk/Night pin a scene. */}
      <div
        style={{
          position: "absolute",
          top: 16,
          right: 16,
          zIndex: 2,
          display: "flex",
          gap: 2,
          padding: 3,
          borderRadius: 999,
          background: "rgba(6,17,30,0.5)",
          backdropFilter: "blur(14px) saturate(1.2)",
          WebkitBackdropFilter: "blur(14px) saturate(1.2)",
          border: "1px solid rgba(255,255,255,0.14)",
          boxShadow: "0 8px 22px rgba(0,8,20,0.35)",
        }}
      >
        {SCENE_OPTS.map(({ key, label, Icon }) => {
          const active = key === activeKey;
          return (
            <button
              key={key}
              type="button"
              title={key === "auto" ? "Auto — match local time" : label}
              aria-pressed={active}
              onClick={() => setOverride(key === "auto" ? null : (key as Scene))}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                height: 30,
                padding: "0 12px",
                border: "none",
                borderRadius: 999,
                cursor: "pointer",
                fontFamily: "var(--font-ui)",
                fontSize: 12,
                fontWeight: 600,
                letterSpacing: "0.01em",
                color: active ? "#ffffff" : "rgba(255,255,255,0.6)",
                background: active
                  ? "linear-gradient(180deg, #2b93ef, #0f6fd0)"
                  : "transparent",
                boxShadow: active ? "0 4px 12px rgba(15,111,208,0.4)" : "none",
                transition: "background 0.15s ease, color 0.15s ease",
              }}
            >
              <Icon style={{ width: 14, height: 14 }} />
              {label}
            </button>
          );
        })}
      </div>

      {/* Sign-in — just a small fancy cursive "Sign in" tucked bottom-right,
          blended into the ocean (no card, no wordmark — the app name is already
          the window title). Legibility comes from a soft text-shadow glow. */}
      {/* Position lives in the .login-hero class so the narrow-window media
          query can move it (inline styles would win over the query). */}
      <div className="login-hero">
        {/* Server address — which self-hosted DesktopArk to sign in to. */}
        {editingServer ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              startSignIn();
            }}
            style={{ marginBottom: 14, display: "flex", flexDirection: "column", alignItems: "inherit", gap: 6 }}
          >
            <label
              htmlFor="server-url"
              style={{
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.12em",
                textTransform: "uppercase",
                color: "rgba(255,255,255,0.7)",
                textShadow: "0 1px 6px rgba(0,10,20,0.5)",
              }}
            >
              Server
            </label>
            <input
              id="server-url"
              className="server-input"
              type="text"
              inputMode="url"
              autoFocus
              autoComplete="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={API_URL_MAX_LENGTH}
              placeholder="desktopark.yourcompany.com"
              value={server}
              disabled={isAuthenticating}
              onChange={(e) => {
                setServer(e.target.value);
                setServerError(null);
              }}
              style={{
                width: 300,
                maxWidth: "80vw",
                height: 38,
                padding: "0 14px",
                borderRadius: 10,
                fontFamily: "var(--font-ui)",
                fontSize: 14,
                color: "#ffffff",
                background: "rgba(6,17,30,0.55)",
                backdropFilter: "blur(14px) saturate(1.2)",
                WebkitBackdropFilter: "blur(14px) saturate(1.2)",
                border: "1px solid rgba(255,255,255,0.18)",
                boxShadow: "0 8px 22px rgba(0,8,20,0.35)",
              }}
            />
          </form>
        ) : (
          <p
            style={{
              marginBottom: 10,
              fontSize: 12,
              color: "rgba(255,255,255,0.7)",
              textShadow: "0 1px 6px rgba(0,10,20,0.5)",
            }}
          >
            Server · <span style={{ color: "#ffffff" }}>{displayServer(server)}</span> ·{" "}
            <button
              type="button"
              className="server-change"
              disabled={isAuthenticating}
              onClick={() => setEditingServer(true)}
            >
              Change
            </button>
          </p>
        )}

        {/* Gabriola / Segoe Script ship with Windows, so no web-font fetch;
            Android falls back to its own cursive face. */}
        <button
          type="button"
          onClick={startSignIn}
          disabled={isAuthenticating}
          className="signin-link"
          style={{
            border: "none",
            background: "transparent",
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: 0,
            transformOrigin: "right center",
            fontFamily: "'Gabriola', 'Segoe Script', cursive",
            fontSize: 38,
            fontWeight: 400,
            lineHeight: 1.1,
            color: "#ffffff",
            textShadow: "0 2px 18px rgba(90,184,255,0.5), 0 1px 3px rgba(0,10,20,0.6)",
          }}
        >
          {isAuthenticating ? (
            "Signing in…"
          ) : (
            <>
              Sign in
              <ArrowRight style={{ width: 22, height: 22, strokeWidth: 2.25 }} />
            </>
          )}
        </button>

        {/* Status / error */}
        {isAuthenticating && (
          <p
            style={{
              marginTop: 8,
              fontSize: 12,
              color: "rgba(255,255,255,0.6)",
              textShadow: "0 1px 6px rgba(0,10,20,0.5)",
            }}
          >
            {IS_ANDROID
              ? "Complete sign-in in your browser."
              : "Complete sign-in in the popup window."}
          </p>
        )}
        {serverError && (
          <p
            style={{
              marginTop: 8,
              fontSize: 14,
              fontWeight: 500,
              color: "#ff9a9a",
              textShadow: "0 1px 6px rgba(0,10,20,0.5)",
            }}
          >
            {serverError}
          </p>
        )}
        {error && (
          <p
            style={{
              marginTop: 8,
              fontSize: 14,
              fontWeight: 500,
              color: "#ff9a9a",
              textShadow: "0 1px 6px rgba(0,10,20,0.5)",
            }}
          >
            {error}
          </p>
        )}
      </div>

      {/* Footer */}
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 26,
          display: "flex",
          justifyContent: "center",
          pointerEvents: "none",
        }}
      >
        <div
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: 10,
            letterSpacing: "0.3em",
            color: "rgba(255,255,255,0.55)",
            textTransform: "uppercase",
            textShadow: "0 1px 8px rgba(0,10,20,0.6)",
          }}
        >
          Protected by enterprise-grade security
        </div>
      </div>
    </div>
  );
}
