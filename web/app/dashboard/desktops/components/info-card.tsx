"use client";

import type { LucideIcon } from "lucide-react";
import { StatusBadge } from "@/app/dashboard/components/status-badge";

interface InfoCardProps {
  icon: LucideIcon;
  title: string;
  subtitle?: string;
  enabled?: boolean;
  /** Single-line metadata, e.g. "Windows 11 • v2.4.1" */
  meta?: React.ReactNode;
}

/**
 * Tiny read-only card. Used for VDI templates and any other "title + status +
 * one line of meta" surfaces.
 */
export function InfoCard({
  icon: Icon,
  title,
  subtitle,
  enabled = true,
  meta,
}: InfoCardProps) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center gap-2 mb-2">
        <Icon className="h-4 w-4 text-teal shrink-0" />
        <span className="text-sm font-semibold text-card-foreground truncate">
          {title}
        </span>
        {!enabled && <StatusBadge status="Disabled" />}
      </div>
      {subtitle && (
        <p className="text-xs text-muted-foreground mb-2 line-clamp-2">
          {subtitle}
        </p>
      )}
      {meta && (
        <p className="text-xs font-medium text-foreground truncate">{meta}</p>
      )}
    </div>
  );
}
