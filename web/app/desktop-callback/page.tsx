"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import {
  NATIVE_CLIENTS,
  isNativeClient,
  NATIVE_STATE_PATTERN,
} from "@/lib/native-clients";

/**
 * /desktop-callback — where a native client's OAuth popup lands.
 *
 * TWO delivery modes, because the two clients have different trust boundaries:
 *
 *  DESKTOP (no query params) — Tauri. Mints a bearer token and writes it into
 *  `window.location.hash`; the Rust side polls the popup's URL and reads it. Safe
 *  because the popup is on OUR origin, so the same-origin policy stops anyone
 *  else reading that hash.
 *
 *  NATIVE (?native=…&state=…&challenge=…) — iOS/Android. Mints a one-time PKCE
 *  CODE and redirects it to an allowlisted app scheme. No token, no session data.
 *  See the NativeRequest block below for why the difference matters.
 *
 * If the user lands here without an active session we surface an error and, in
 * native mode, pass that error to the app rather than leaving it hanging.
 */

interface Payload {
  session: unknown;
  token: string | null;
  error: string | null;
}

/**
 * NATIVE (mobile) MODE — ?native=<key>&state=<nonce>&challenge=<S256>
 *
 * A native client's result comes back through an OS URL-scheme redirect, and
 * custom schemes are NOT exclusive: any installed app can register the same one.
 * ASWebAuthenticationSession intercepts the scheme in-session and is safe, but
 * this page is just a URL — nothing stops it being opened in plain Safari or
 * another app's in-app browser, where the redirect goes to whoever claimed the
 * scheme first.
 *
 * So the native branch NEVER sends a token (or the session) through the redirect.
 * It sends a one-time PKCE code, useless without the verifier the app kept in
 * memory and never transmitted. The app exchanges code+verifier for the token
 * over TLS, direct to us. See lib/desktop-auth-codes.ts for the full model.
 *
 * The desktop (Tauri) branch below is unchanged: it writes the token into
 * location.hash, which is protected by the same-origin policy because the client
 * reads it from a window on OUR origin. That guarantee is what native mode lacks.
 */
type NativeRequest =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "valid"; clientKey: string; redirectBase: string; state: string; challenge: string };

/** sha256 → base64url is always exactly 43 unpadded chars. */
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

function readNativeRequest(): NativeRequest {
  const params = new URLSearchParams(window.location.search);
  const clientKey = params.get("native");
  if (!clientKey) return { kind: "none" };

  const entry = isNativeClient(clientKey) ? NATIVE_CLIENTS[clientKey] : null;
  const state = params.get("state") ?? "";
  const challenge = params.get("challenge") ?? "";
  // Every part must be well-formed. A native request missing its challenge is not
  // "an old client to fall back for" — it is the exact request we refuse to serve.
  if (
    !entry ||
    !NATIVE_STATE_PATTERN.test(state) ||
    !PKCE_CHALLENGE_RE.test(challenge)
  ) {
    return { kind: "invalid" };
  }
  return { kind: "valid", clientKey, redirectBase: entry.redirectBase, state, challenge };
}

/** Hand a code (or an error) to the native app through the scheme redirect. */
function deliverNative(
  native: Extract<NativeRequest, { kind: "valid" }>,
  result: { code: string | null; error: string | null }
) {
  window.location.replace(
    native.redirectBase +
      "#DESKTOPARK_AUTH:" +
      encodeURIComponent(
        JSON.stringify({ code: result.code, error: result.error, state: native.state })
      )
  );
}

/** Desktop (Tauri) delivery: same-origin hash the Rust side polls. */
function setHashPayload(payload: Payload) {
  // Encode and stuff into the URL hash so the Rust polling loop can pick it up.
  // Hash changes do not trigger navigation, so this is safe inside any webview.
  window.location.hash =
    "DESKTOPARK_AUTH:" + encodeURIComponent(JSON.stringify(payload));
}

export default function DesktopCallbackPage() {
  const [status, setStatus] = useState<"working" | "done" | "error">(
    "working"
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      const native = readNativeRequest();
      if (native.kind === "invalid") {
        // Fail closed. We do NOT fall back to the desktop hash path here: a
        // malformed native request means someone is driving this page in a way
        // the app never would, and the answer to that is nothing at all.
        if (cancelled) return;
        setErrorMsg("Invalid sign-in request");
        setStatus("error");
        return;
      }
      try {
        // 1. Confirm a real web session exists.
        const sessionRes = await fetch("/api/auth/session", {
          credentials: "include",
        });
        const session = await sessionRes.json();

        if (!session?.user) {
          if (cancelled) return;
          const msg = "Not signed in";
          setErrorMsg(msg);
          setStatus("error");
          if (native.kind === "valid") deliverNative(native, { code: null, error: msg });
          else setHashPayload({ session: null, token: null, error: msg });
          return;
        }

        // 2a. NATIVE: mint a one-time code bound to the app's PKCE challenge.
        //     No token and no session data crosses the scheme boundary.
        if (native.kind === "valid") {
          const codeRes = await fetch("/api/auth/desktop-token/authorize", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              clientKey: native.clientKey,
              codeChallenge: native.challenge,
            }),
          });
          const codeData = await codeRes.json();
          if (cancelled) return;

          if (!codeRes.ok || !codeData?.code) {
            const msg = "Sign-in could not be completed";
            setErrorMsg(msg);
            setStatus("error");
            deliverNative(native, { code: null, error: msg });
            return;
          }
          setStatus("done");
          deliverNative(native, { code: codeData.code, error: null });
          return;
        }

        // 2b. DESKTOP: mint the bearer token directly — the hash it lands in is
        //     same-origin, so only our own popup can read it.
        const tokenRes = await fetch("/api/auth/desktop-token", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deviceLabel: "desktop-client" }),
        });
        const tokenData = await tokenRes.json();

        if (!tokenRes.ok || !tokenData?.token) {
          const msg = tokenData?.error || "Token mint failed";
          if (cancelled) return;
          setErrorMsg(msg);
          setStatus("error");
          setHashPayload({ session, token: null, error: msg });
          return;
        }

        // 3. Hand the payload off to Rust via location.hash.
        if (cancelled) return;
        setStatus("done");
        setHashPayload({ session, token: tokenData.token, error: null });
      } catch (err) {
        if (cancelled) return;
        // Real reason to the console only — the displayed/forwarded string stays
        // generic so nothing about our endpoints rides along with it.
        console.error(`[desktop-callback] sign-in failed: ${String(err)}`);
        const msg = "Sign-in could not be completed";
        setErrorMsg(msg);
        setStatus("error");
        if (native.kind === "valid") deliverNative(native, { code: null, error: msg });
        else setHashPayload({ session: null, token: null, error: msg });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-white dark:bg-[#0a101e] px-6">
      <div className="flex items-center gap-2 mb-10">
        <Image src="/logoNoBak.png" alt="DesktopArk" width={217} height={197} className="h-8 w-auto" />
        <span className="text-xl font-bold tracking-tight text-navy dark:text-white">
          Desktop<span className="text-teal">Ark</span>
        </span>
      </div>

      {status === "working" && (
        <>
          <div className="mb-4 h-10 w-10 animate-spin rounded-full border-2 border-teal border-t-transparent" />
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Completing sign-in…
          </p>
        </>
      )}

      {status === "done" && (
        <>
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-teal/10">
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#0ea5e9"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="20 6 9 17 4 12" />
            </svg>
          </div>
          <p className="mb-1 text-lg font-medium text-navy dark:text-white">
            You&apos;re signed in
          </p>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            This window will close automatically.
          </p>
        </>
      )}

      {status === "error" && (
        <>
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-red-50 dark:bg-red-500/10">
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#ef4444"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </div>
          <p className="mb-1 text-lg font-medium text-navy dark:text-white">
            Sign-in failed
          </p>
          <p className="max-w-sm text-center text-sm text-slate-500 dark:text-slate-400">
            {errorMsg ?? "Something went wrong."}
          </p>
        </>
      )}
    </div>
  );
}
