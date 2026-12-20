import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { WindowsIdentityProvider } from "./hooks/use-windows-identity";
import { DEFAULT_API_URL } from "./lib/config";
import "./index.css";

// ── DEV: pin the control plane to the local server ─────────────────────────────
//
// The API base URL is PERSISTED in the Tauri store, stamped once at login (see
// auth.rs). Every later request reads the store, not DEFAULT_API_URL — and the store
// is shared between dev and packaged builds because they share an app identifier. So
// signing in once from a production build latches every future `npm run tauri dev`
// session onto the DEPLOYED server, silently: the code says localhost, the traffic
// goes to prod, and the only tell is the full URL in the request log.
//
// That turns every server-side change into a deploy before it can be tested. In DEV we
// re-stamp the store on boot so the running server is the one the code intends. Awaited
// before render so it lands ahead of the first request.
//
// Production is untouched — the stored URL from login remains authoritative there.
async function pinDevApiUrl(): Promise<void> {
  if (!import.meta.env.DEV) return;
  try {
    const current = await invoke<string>("get_api_url");
    if (current === DEFAULT_API_URL) return;
    await invoke("set_api_url", { url: DEFAULT_API_URL });
    console.info(`[dev] API base URL pinned to ${DEFAULT_API_URL} (was ${current || "unset"})`);
  } catch (e) {
    // Never block startup on this — worst case the stored URL stands and the request
    // log shows where traffic is actually going.
    console.warn("[dev] could not pin API URL:", e);
  }
}

// Central React Query config (project convention): no retry, infinite staleness,
// no refetch-on-focus. The desktop app reaches the web control plane through the
// Rust `api_request` relay (bearer token added server-side, no CORS).
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
    },
  },
});

void pinDevApiUrl().finally(() => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        {/* Holds the user's Windows account (pool entitlement identity) for the app
            session, so credentials are typed once rather than once per connect. */}
        <WindowsIdentityProvider>
          <App />
        </WindowsIdentityProvider>
      </QueryClientProvider>
    </React.StrictMode>
  );
});
