"use client";

import { useState, useRef, useEffect } from "react";
import { Bell, CheckCheck, ExternalLink } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { SeverityBadge } from "@/app/components/ui/severity-badge";
import {
  useUnreadAlertCount,
  useAlerts,
  useMarkAlertRead,
  useMarkAllAlertsRead,
} from "@/lib/hooks/use-alerts";
import { ALERT_LIMITS } from "@/lib/alert-limits";

function timeAgo(dateStr: string | undefined | null): string {
  if (!dateStr) return "unknown";
  const then = new Date(dateStr).getTime();
  if (isNaN(then)) return "unknown";
  const diff = Math.max(0, Date.now() - then);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // No alerting feature yet — don't fetch the count or the list on every page.
  // Both fire only once the user opens the bell.
  const { data: unreadData } = useUnreadAlertCount({ enabled: open });
  const { data: alerts } = useAlerts(undefined, { enabled: open });
  const markRead = useMarkAlertRead();
  const markAllRead = useMarkAllAlertsRead();

  const unreadCount = unreadData?.count ?? 0;
  const recentAlerts = (alerts ?? []).slice(0, ALERT_LIMITS.BELL_DROPDOWN_MAX_ITEMS);

  // Close on click outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    if (open) {
      document.addEventListener("mousedown", handleClickOutside);
      return () => document.removeEventListener("mousedown", handleClickOutside);
    }
  }, [open]);

  const handleAlertClick = (alertId: string, isRead: boolean) => {
    if (!isRead) {
      markRead.mutate(alertId);
    }
  };

  return (
    <div className="relative" ref={ref}>
      {/* Bell button */}
      <button
        className="relative rounded-lg p-2 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
        onClick={() => setOpen(!open)}
        aria-label="Notifications"
      >
        <Bell className="h-4.5 w-4.5" />
        {unreadCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-bold text-white">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {/* Dropdown */}
      {open && (
        <div className="absolute right-0 top-full mt-2 w-80 sm:w-96 rounded-xl border border-border bg-card shadow-xl z-50">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h4 className="text-sm font-semibold text-card-foreground">
              Notifications
            </h4>
            {unreadCount > 0 && (
              <button
                className="flex items-center gap-1 text-xs text-teal hover:text-teal/80 transition-colors"
                onClick={() => markAllRead.mutate()}
                disabled={markAllRead.isPending}
              >
                <CheckCheck className="h-3.5 w-3.5" />
                Mark all read
              </button>
            )}
          </div>

          {/* Alert list */}
          <div className="max-h-96 overflow-y-auto">
            {recentAlerts.length === 0 ? (
              <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                No alerts yet
              </div>
            ) : (
              recentAlerts.map((alert) => {
                const isRead = (alert.read_by ?? []).length > 0;
                return (
                  <button
                    key={alert.id}
                    className={cn(
                      "flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-muted/50 transition-colors border-b border-border last:border-0",
                      !isRead && "bg-teal/5"
                    )}
                    onClick={() => handleAlertClick(alert.id, isRead)}
                  >
                    {/* Unread dot */}
                    <div className="mt-1.5 shrink-0">
                      {!isRead ? (
                        <span className="block h-2 w-2 rounded-full bg-teal" />
                      ) : (
                        <span className="block h-2 w-2" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <SeverityBadge severity={alert.severity} />
                        <span className="text-xs text-muted-foreground">
                          {timeAgo(alert.created_at)}
                        </span>
                      </div>
                      <p className="mt-1 text-sm font-medium text-card-foreground truncate">
                        {alert.title}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">
                        {alert.desktop_name}
                        {alert.previous_status && alert.current_status && (
                          <span>
                            {" "}&middot; {alert.previous_status} &rarr; {alert.current_status}
                          </span>
                        )}
                      </p>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Footer */}
          <div className="border-t border-border px-4 py-2.5">
            <Link
              href="/dashboard/alerts"
              className="flex items-center justify-center gap-1.5 text-xs font-medium text-teal hover:text-teal/80 transition-colors"
              onClick={() => setOpen(false)}
            >
              View all alerts
              <ExternalLink className="h-3 w-3" />
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
