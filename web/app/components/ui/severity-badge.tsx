import { cn } from "@/lib/utils";
import { safeString } from "@/lib/safe-data";

type SeverityType = "critical" | "warning" | "info";

interface SeverityBadgeProps {
  severity: string;
  className?: string;
}

function resolveSeverity(raw: string | undefined | null): SeverityType {
  const s = safeString(raw, "alert.severity", "info").toLowerCase();
  if (s === "critical") return "critical";
  if (s === "warning") return "warning";
  return "info";
}

const styles: Record<SeverityType, string> = {
  critical:
    "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-400",
  warning:
    "bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-400",
  info:
    "bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-400",
};

const dotStyles: Record<SeverityType, string> = {
  critical: "bg-red-500",
  warning: "bg-amber-500",
  info: "bg-blue-500",
};

export function SeverityBadge({ severity, className }: SeverityBadgeProps) {
  const resolved = resolveSeverity(severity);

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
        styles[resolved],
        className
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", dotStyles[resolved])} />
      {severity ?? "Info"}
    </span>
  );
}
