"use client";

import type { LucideIcon } from "lucide-react";
import { Plus, Power, PowerOff, Trash2, MonitorCog, Pencil, Gauge, AlertTriangle, Monitor, Loader2 } from "lucide-react";
// Note: the add-member button icon defaults to Plus but is overridable per caller
// (VDI pools use a "people" icon for access-management).
import { StatusBadge } from "@/app/dashboard/components/status-badge";

export interface PoolCardStat {
  label: string;
  value: React.ReactNode;
}

interface PoolCardProps {
  icon: LucideIcon;
  title: string;
  subtitle?: string;
  /** When false, the card shows a "Disabled" status badge in the header. */
  enabled?: boolean;
  stats: PoolCardStat[];
  /** When provided, renders a trash icon in the card header. */
  onDelete?: () => void;
  /** Tooltip for the delete button (defaults to "Delete"). */
  deleteLabel?: string;
  /**
   * When provided, renders a Power / PowerOff icon button next to the trash
   * icon. The icon flips based on the `enabled` prop. Used for sparse
   * enable/disable toggles where we don't want a full edit dialog.
   */
  onToggleEnabled?: () => void;
  /** Whether the toggle button is currently in a pending state (disables click). */
  toggleEnabledPending?: boolean;
  /**
   * When provided, renders a Plus icon button in the card header. Used by
   * VDI pools to add a new member (desktop) without scrolling to a section
   * header button.
   */
  onAddMember?: () => void;
  /** Tooltip for the add-member button (defaults to "Add member"). */
  addMemberLabel?: string;
  /**
   * Icon for the add-member button (defaults to Plus). Callers whose action is
   * NOT "add a desktop" (e.g. VDI access management) should pass a clearer icon
   * so the button doesn't read as "add desktop".
   */
  addMemberIcon?: LucideIcon;
  /** When provided, renders a "manage desktops" icon button in the header. */
  onManage?: () => void;
  /** Tooltip for the manage button (defaults to "Manage desktops"). */
  manageLabel?: string;
  /** When provided, renders a pencil (edit) icon button in the header. */
  onEdit?: () => void;
  /** Tooltip for the edit button (defaults to "Edit pool"). */
  editLabel?: string;
  /** When provided, renders a gauge (scale) icon button in the header. */
  onScale?: () => void;
  /** Tooltip for the scale button (defaults to "Scale pool"). */
  scaleLabel?: string;
  /** Optional amber warning line under the subtitle (e.g. "paused — low storage"). */
  warning?: string;
  /**
   * When provided, renders a waterline capacity bar under the stats
   * (e.g. desktops provisioned vs max size).
   */
  progress?: { value: number; max: number; label?: string };
  /**
   * When provided, renders a prominent full-width primary button at the bottom
   * of the card — the end-user "Connect to this pool" action. Opt-in, so the
   * admin pool cards (which only pass icon actions) are unaffected.
   */
  onConnect?: () => void;
  /** Label for the connect button (defaults to "Connect"). */
  connectLabel?: string;
  /** Spinner + disabled while a lease is in flight. */
  connectPending?: boolean;
  /** Disable the connect button (e.g. pool disabled). */
  connectDisabled?: boolean;
  /** Optional generic error line shown under the connect button (e.g. lease failed). */
  error?: string;
}

/**
 * Generic pool / collection summary card. Used by both RDS host pools and
 * VDI host pools so we keep one consistent visual treatment.
 */
export function PoolCard({
  icon: Icon,
  title,
  subtitle,
  enabled = true,
  stats,
  onDelete,
  deleteLabel = "Delete",
  onToggleEnabled,
  toggleEnabledPending = false,
  onAddMember,
  addMemberLabel = "Add member",
  addMemberIcon: AddMemberIcon = Plus,
  onManage,
  manageLabel = "Manage desktops",
  onEdit,
  editLabel = "Edit pool",
  onScale,
  scaleLabel = "Scale pool",
  warning,
  progress,
  onConnect,
  connectLabel = "Connect",
  connectPending = false,
  connectDisabled = false,
  error,
}: PoolCardProps) {
  const pct =
    progress && progress.max > 0
      ? Math.min(100, Math.round((progress.value / progress.max) * 100))
      : 0;
  return (
    <div className="group rounded-xl border border-border bg-card p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-teal/40 hover:shadow-[var(--shadow-md)]">
      <div className="flex items-center gap-2 mb-2">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--primary-soft)] text-teal transition-colors group-hover:bg-teal group-hover:text-white">
          <Icon className="h-4 w-4" />
        </span>
        <span className="text-sm font-semibold text-card-foreground truncate">
          {title}
        </span>
        {!enabled && <StatusBadge status="Disabled" />}
        {(onManage || onScale || onEdit || onAddMember || onToggleEnabled || onDelete) && (
          <div className="ml-auto flex items-center gap-1 shrink-0">
            {onScale && (
              <button
                type="button"
                className="rounded p-1 text-muted-foreground hover:text-teal hover:bg-teal/10 transition-colors"
                title={scaleLabel}
                onClick={onScale}
              >
                <Gauge className="h-3.5 w-3.5" />
              </button>
            )}
            {onManage && (
              <button
                type="button"
                className="rounded p-1 text-muted-foreground hover:text-teal hover:bg-teal/10 transition-colors"
                title={manageLabel}
                onClick={onManage}
              >
                <MonitorCog className="h-3.5 w-3.5" />
              </button>
            )}
            {onEdit && (
              <button
                type="button"
                className="rounded p-1 text-muted-foreground hover:text-teal hover:bg-teal/10 transition-colors"
                title={editLabel}
                onClick={onEdit}
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            )}
            {onAddMember && (
              <button
                type="button"
                className="rounded p-1 text-muted-foreground hover:text-teal hover:bg-teal/10 transition-colors"
                title={addMemberLabel}
                onClick={onAddMember}
              >
                <AddMemberIcon className="h-3.5 w-3.5" />
              </button>
            )}
            {onToggleEnabled && (
              <button
                type="button"
                className={`rounded p-1 text-muted-foreground hover:bg-muted transition-colors disabled:opacity-50 ${
                  enabled ? "hover:text-amber-600" : "hover:text-emerald-600"
                }`}
                title={enabled ? "Disable pool" : "Enable pool"}
                onClick={onToggleEnabled}
                disabled={toggleEnabledPending}
              >
                {enabled ? (
                  <PowerOff className="h-3.5 w-3.5" />
                ) : (
                  <Power className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                className="rounded p-1 text-muted-foreground hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
                title={deleteLabel}
                onClick={onDelete}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>
      {subtitle && (
        <p className="text-xs text-muted-foreground mb-1">{subtitle}</p>
      )}
      {warning && (
        <p className="mb-2 flex items-center gap-1 text-xs font-medium text-[var(--warn)]">
          <AlertTriangle className="h-3 w-3 shrink-0" />
          {warning}
        </p>
      )}
      {stats.length > 0 && (
        <div className="grid grid-cols-2 gap-2 text-xs">
          {stats.map((stat) => (
            <div key={stat.label}>
              <span className="text-muted-foreground">{stat.label}</span>
              <p className="font-medium text-foreground truncate">
                {stat.value}
              </p>
            </div>
          ))}
        </div>
      )}
      {progress && (
        <div className="mt-3">
          <div className="mb-1 flex items-center justify-between">
            <span className="ark-eyebrow">{progress.label ?? "Capacity"}</span>
            <span className="font-mono text-[11px] text-muted-foreground">
              {progress.value}/{progress.max}
            </span>
          </div>
          <div className="ark-progress">
            <div className="ark-progress__bar" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}
      {onConnect && (
        <div className="mt-3">
          <button
            type="button"
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
            onClick={onConnect}
            disabled={connectPending || connectDisabled}
          >
            {connectPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Monitor className="h-3.5 w-3.5" />
            )}
            {connectPending ? "Connecting…" : connectLabel}
          </button>
          {error && (
            <p className="mt-1.5 text-[11px] font-medium text-red-500">{error}</p>
          )}
        </div>
      )}
    </div>
  );
}
