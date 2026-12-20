import type { LucideIcon } from "lucide-react";
import { AlertTriangle } from "lucide-react";

// Reusable inline alert banner (not a modal). Centralizes the coral/danger/info callout
// pattern that was previously copy-pasted inline (e.g. dashboard/page.tsx), so every
// workspace-level warning looks the same in light + dark. Use for: offline agent, low
// storage, degraded state, etc.
type AlertVariant = "warning" | "danger" | "info";

const VARIANT: Record<AlertVariant, { border: string; bg: string; icon: string }> = {
  warning: { border: "border-coral/30", bg: "bg-coral/5", icon: "text-coral" },
  danger: { border: "border-red-500/30", bg: "bg-red-500/5", icon: "text-red-500" },
  info: { border: "border-teal/30", bg: "bg-teal/5", icon: "text-teal" },
};

interface AlertBannerProps {
  variant?: AlertVariant;
  icon?: LucideIcon;
  title: string;
  message?: string;
  /** Optional right-aligned action (a Link/button) — kept generic for reuse. */
  action?: React.ReactNode;
}

export function AlertBanner({
  variant = "warning",
  icon: Icon = AlertTriangle,
  title,
  message,
  action,
}: AlertBannerProps) {
  const v = VARIANT[variant];
  return (
    <div className={`flex items-center gap-3 rounded-xl border ${v.border} ${v.bg} p-4`}>
      <Icon className={`h-5 w-5 ${v.icon} shrink-0`} />
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {message && <p className="text-xs text-muted-foreground">{message}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
