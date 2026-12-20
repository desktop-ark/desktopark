"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AlertSeverity = "critical" | "warning" | "info";

export interface Alert {
  id: string;
  workspace: string;
  alert_type: string;
  severity: AlertSeverity;
  desktop_id: string;
  desktop_name: string;
  title: string;
  message: string;
  previous_status: string | null;
  current_status: string | null;
  dedup_key: string;
  read_by: string[];
  metadata: Record<string, unknown>;
  resolved_at: string | null;
  created_at: string;
}

export interface AlertRule {
  id: string;
  workspace: string;
  name: string;
  enabled: boolean;
  trigger_statuses: string[];
  desktop_filter: string[];
  severity: AlertSeverity;
  cooldown_minutes: number | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface UnreadCount {
  count: number;
}

export interface AlertFilters {
  severity?: AlertSeverity;
  desktop_id?: string;
  resolved?: boolean;
}

// ---------------------------------------------------------------------------
// Query keys
// ---------------------------------------------------------------------------

export const alertKeys = {
  all: ["alerts"] as const,
  list: (filters?: AlertFilters) => [...alertKeys.all, "list", filters ?? {}] as const,
  unreadCount: () => [...alertKeys.all, "unreadCount"] as const,
  rules: () => [...alertKeys.all, "rules"] as const,
};

// ---------------------------------------------------------------------------
// Fetcher helpers
// ---------------------------------------------------------------------------

async function fetchApi<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`API error (${res.status})`);
  }
  return res.json();
}

async function mutateApi<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    throw new Error(`API error (${res.status})`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Query hooks
// ---------------------------------------------------------------------------

export function useAlerts(filters?: AlertFilters, options?: { enabled?: boolean }) {
  const params = new URLSearchParams();
  if (filters?.severity) params.set("severity", filters.severity);
  if (filters?.desktop_id) params.set("desktop_id", filters.desktop_id);
  if (filters?.resolved !== undefined) params.set("resolved", String(filters.resolved));
  const qs = params.toString();

  return useQuery({
    queryKey: alertKeys.list(filters),
    queryFn: () => fetchApi<Alert[]>(`/api/alerts${qs ? `?${qs}` : ""}`),
    // Opt-in: callers (e.g. the notification bell) pass enabled:false to avoid
    // firing on every page until the user actually opens the dropdown.
    enabled: options?.enabled ?? true,
  });
}

export function useUnreadAlertCount(options?: { enabled?: boolean }) {
  // No polling — inherits the central config (fetch once, no auto-refire). The
  // count refreshes when alerts are marked read (those mutations invalidate it).
  return useQuery({
    queryKey: alertKeys.unreadCount(),
    queryFn: () => fetchApi<UnreadCount>("/api/alerts/unread-count"),
    enabled: options?.enabled ?? true,
  });
}

export function useAlertRules() {
  return useQuery({
    queryKey: alertKeys.rules(),
    queryFn: () => fetchApi<AlertRule[]>("/api/alerts/rules"),
  });
}

// ---------------------------------------------------------------------------
// Mutation hooks
// ---------------------------------------------------------------------------

export function useMarkAlertRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (alertId: string) => {
      return mutateApi<{ success: boolean }>(
        `/api/alerts/${encodeURIComponent(alertId)}/read`,
        "POST"
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: alertKeys.all });
    },
  });
}

export function useMarkAllAlertsRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      return mutateApi<{ success: boolean; updated: number }>(
        "/api/alerts/mark-all-read",
        "POST"
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: alertKeys.all });
    },
  });
}

export function useCreateAlertRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (params: {
      name: string;
      trigger_statuses: string[];
      severity: AlertSeverity;
      desktop_filter?: string[];
      cooldown_minutes?: number | null;
      enabled?: boolean;
    }) => {
      return mutateApi<AlertRule>("/api/alerts/rules", "POST", params);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: alertKeys.rules() });
    },
  });
}

export function useUpdateAlertRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      ...params
    }: {
      id: string;
      name?: string;
      trigger_statuses?: string[];
      severity?: AlertSeverity;
      desktop_filter?: string[];
      cooldown_minutes?: number | null;
      enabled?: boolean;
    }) => {
      return mutateApi<AlertRule>(
        `/api/alerts/rules/${encodeURIComponent(id)}`,
        "PUT",
        params
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: alertKeys.rules() });
    },
  });
}

export function useDeleteAlertRule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      return mutateApi<{ success: boolean }>(
        `/api/alerts/rules/${encodeURIComponent(id)}`,
        "DELETE"
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: alertKeys.rules() });
    },
  });
}
