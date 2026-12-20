import { cn } from "@/lib/utils";
import { safeString } from "@/lib/safe-data";

type StatusType =
  | "online"
  | "offline"
  | "warning"
  | "pending"
  | "disabled"
  | "unknown";

interface StatusBadgeProps {
  status: string;
  className?: string;
}

function resolveStatus(raw: string | undefined | null): StatusType {
  const s = safeString(raw, "status-badge.status", "unknown").toLowerCase();
  // Desktop / VM lifecycle states (DesktopStatus)
  if (s === "running") return "online";
  if (s === "provisioning" || s === "starting" || s === "stopping" || s === "deleting")
    return "pending";
  if (s === "stopped") return "disabled";
  if (s === "paused") return "warning"; // cleanly paused — amber, not a fault
  if (s === "maintenance") return "warning"; // deliberately out of service — amber, not a fault
  if (s === "critical" || s === "error" || s === "terminated") return "offline"; // PausedCritical etc — red
  // Generic / infra states
  if (s === "ok" || s === "active" || s === "connected" || s === "online")
    return "online";
  if (s === "disabled" || s === "disconnected" || s === "offline")
    return "offline";
  if (s === "needsattention" || s === "sslerror" || s === "warning" || s === "idle")
    return "warning";
  if (s === "notverified" || s === "notinsite") return "disabled";
  return "unknown";
}

// ARK semantic tokens — one color source per state, auto-adapts light/dark
// (mirrors the .ark-badge--* classes in globals.css). No dark: variants needed.
const styles: Record<StatusType, string> = {
  online: "bg-[var(--success-soft)] text-[var(--success)]",
  offline: "bg-[var(--danger-soft)] text-[var(--danger)]",
  warning: "bg-[var(--warn-soft)] text-[var(--warn)]",
  pending: "bg-[var(--primary-soft)] text-teal",
  disabled: "bg-muted text-muted-foreground",
  unknown: "bg-muted text-muted-foreground/80",
};

const dotStyles: Record<StatusType, string> = {
  online: "bg-[var(--success)]",
  offline: "bg-[var(--danger)]",
  warning: "bg-[var(--warn)]",
  pending: "bg-teal",
  disabled: "bg-muted-foreground",
  unknown: "bg-muted-foreground/70",
};

export function StatusBadge({ status, className }: StatusBadgeProps) {
  const resolved = resolveStatus(status);
  // Capitalize lower-case lifecycle words (running -> Running) but leave
  // acronyms / mixed-case labels (e.g. "VDI") untouched.
  const label =
    status && status === status.toLowerCase()
      ? status.charAt(0).toUpperCase() + status.slice(1)
      : status;

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
        styles[resolved],
        className
      )}
    >
      <span
        className={cn(
          "h-1.5 w-1.5 rounded-full",
          dotStyles[resolved],
          resolved === "pending" && "animate-pulse"
        )}
      />
      {label ?? "Unknown"}
    </span>
  );
}
