import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

interface StatCardProps {
  label: string;
  value: string | number;
  icon: LucideIcon;
  trend?: { value: string; positive: boolean };
  variant?: "default" | "warning" | "success";
}

const variantStyles = {
  default: "border-border bg-card",
  warning: "border-coral/30 bg-coral/5",
  success: "border-emerald-500/30 bg-emerald-500/5",
};

const iconVariantStyles = {
  default: "bg-teal/10 text-teal",
  warning: "bg-coral/10 text-coral",
  success: "bg-emerald-500/10 text-emerald-500",
};

export function StatCard({
  label,
  value,
  icon: Icon,
  trend,
  variant = "default",
}: StatCardProps) {
  return (
    <div
      className={cn(
        "rounded-xl border p-4 shadow-sm transition-shadow hover:shadow-md",
        variantStyles[variant]
      )}
    >
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs font-medium text-muted-foreground">{label}</p>
          <p className="mt-1 text-2xl font-bold text-card-foreground">
            {value}
          </p>
          {trend && (
            <p
              className={cn(
                "mt-1 text-xs font-medium",
                trend.positive ? "text-emerald-600" : "text-red-500"
              )}
            >
              {trend.value}
            </p>
          )}
        </div>
        <div
          className={cn(
            "rounded-lg p-2.5",
            iconVariantStyles[variant]
          )}
        >
          <Icon className="h-5 w-5" />
        </div>
      </div>
    </div>
  );
}
