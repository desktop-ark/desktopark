"use client";

import { SessionProvider } from "next-auth/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { ThemeProvider } from "next-themes";
import { useState } from "react";

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        // retry:false only stops in-place retries of ONE fetch attempt. An
        // already-errored query (no data) is re-fired on every component mount
        // unless retryOnMount is false — that default-true behavior is what let a
        // persistent 404 + remounting page machine-gun the backend. This is THE
        // fix for the loop: an errored query stays errored until an explicit
        // invalidation/refetch (mutations) or a full reload.
        retryOnMount: false,
        staleTime: Infinity,
        // staleTime + these govern SUCCESSFUL data only (errored queries have no
        // data, so they fall through to retryOnMount above). Kept so fresh data
        // comes from mutation invalidation, not background refetching.
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

let browserQueryClient: QueryClient | undefined;

function getQueryClient() {
  if (typeof window === "undefined") {
    // Server: always make a new query client
    return makeQueryClient();
  }
  // Browser: make a new client if we don't have one yet
  if (!browserQueryClient) browserQueryClient = makeQueryClient();
  return browserQueryClient;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => getQueryClient());

  return (
    <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false}>
      {/* refetchOnWindowFocus/refetchInterval default to ON in next-auth and were
          re-firing /api/auth/session (each hit re-runs the JWT callback + a DB read).
          Turn both off: session is fetched once on mount and shared via context to
          every useSession() consumer. */}
      <SessionProvider refetchOnWindowFocus={false} refetchInterval={0}>
        <QueryClientProvider client={queryClient}>
          {children}
          <ReactQueryDevtools initialIsOpen={false} />
        </QueryClientProvider>
      </SessionProvider>
    </ThemeProvider>
  );
}
