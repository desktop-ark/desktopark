"use client";

import { useState, useEffect } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  useCreateAlertRule,
  useUpdateAlertRule,
  type AlertRule,
  type AlertSeverity,
} from "@/lib/hooks/use-alerts";
import { validateTextField, sanitizeInput } from "@/lib/validation";
import { ALERT_LIMITS } from "@/lib/alert-limits";

const DESKTOP_STATUSES = [
  { value: "running", label: "Running" },
  { value: "stopped", label: "Stopped" },
  { value: "provisioning", label: "Provisioning" },
  { value: "error", label: "Error" },
  { value: "unknown", label: "Unknown" },
  { value: "starting", label: "Starting" },
  { value: "stopping", label: "Stopping" },
  { value: "terminated", label: "Terminated" },
] as const;

const SEVERITIES: { value: AlertSeverity; label: string; color: string }[] = [
  { value: "critical", label: "Critical", color: "text-red-600 dark:text-red-400" },
  { value: "warning", label: "Warning", color: "text-amber-600 dark:text-amber-400" },
  { value: "info", label: "Info", color: "text-blue-600 dark:text-blue-400" },
];

interface RuleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rule: AlertRule | null; // null = create mode
}

export function RuleDialog({ open, onOpenChange, rule }: RuleDialogProps) {
  const createRule = useCreateAlertRule();
  const updateRule = useUpdateAlertRule();

  const isEdit = !!rule;

  const [name, setName] = useState("");
  const [triggerStatuses, setTriggerStatuses] = useState<string[]>([]);
  const [severity, setSeverity] = useState<AlertSeverity>("warning");
  const [cooldownMinutes, setCooldownMinutes] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Reset form when opening
  useEffect(() => {
    if (open) {
      if (rule) {
        setName(rule.name);
        setTriggerStatuses(rule.trigger_statuses ?? []);
        setSeverity(rule.severity);
        setCooldownMinutes(rule.cooldown_minutes != null ? String(rule.cooldown_minutes) : "");
        setEnabled(rule.enabled);
      } else {
        setName("");
        setTriggerStatuses([]);
        setSeverity("warning");
        setCooldownMinutes("");
        setEnabled(true);
      }
      setError(null);
    }
  }, [open, rule]);

  const toggleStatus = (status: string) => {
    setTriggerStatuses((prev) =>
      prev.includes(status)
        ? prev.filter((s) => s !== status)
        : [...prev, status]
    );
  };

  const handleSubmit = () => {
    setError(null);

    // Validate name
    const nameCheck = validateTextField(
      sanitizeInput(name),
      "Rule name",
      ALERT_LIMITS.MAX_RULE_NAME_LENGTH
    );
    if (!nameCheck.valid) {
      setError(nameCheck.error ?? "Invalid name");
      return;
    }

    // Validate trigger statuses
    if (triggerStatuses.length === 0) {
      setError("Select at least one trigger status");
      return;
    }
    if (triggerStatuses.length > ALERT_LIMITS.MAX_TRIGGER_STATUSES) {
      setError(`Maximum ${ALERT_LIMITS.MAX_TRIGGER_STATUSES} trigger statuses`);
      return;
    }

    // Validate cooldown
    const cooldown = cooldownMinutes ? parseInt(cooldownMinutes, 10) : null;
    if (cooldown !== null && (isNaN(cooldown) || cooldown < 0 || cooldown > 1440)) {
      setError("Cooldown must be between 0 and 1440 minutes");
      return;
    }

    const payload = {
      name: sanitizeInput(name),
      trigger_statuses: triggerStatuses,
      severity,
      cooldown_minutes: cooldown,
      enabled,
    };

    if (isEdit) {
      updateRule.mutate(
        { id: rule.id, ...payload },
        {
          onSuccess: () => onOpenChange(false),
          onError: () => setError("Failed to update rule"),
        }
      );
    } else {
      createRule.mutate(payload, {
        onSuccess: () => onOpenChange(false),
        onError: () => setError("Failed to create rule"),
      });
    }
  };

  if (!open) return null;

  const isPending = createRule.isPending || updateRule.isPending;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/60"
        onClick={() => onOpenChange(false)}
      />

      {/* Dialog */}
      <div className="relative z-10 w-full max-w-lg rounded-xl border border-border bg-card p-6 shadow-lg mx-4 max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between mb-5">
          <h3 className="text-lg font-semibold text-card-foreground">
            {isEdit ? "Edit Alert Rule" : "Create Alert Rule"}
          </h3>
          <button
            className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted transition-colors"
            onClick={() => onOpenChange(false)}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Error */}
        {error && (
          <div className="mb-4 rounded-lg bg-red-100 dark:bg-red-500/15 px-3 py-2 text-sm text-red-700 dark:text-red-400">
            {error}
          </div>
        )}

        {/* Name */}
        <div className="mb-4">
          <label className="block text-sm font-medium text-card-foreground mb-1.5">
            Rule Name
          </label>
          <input
            type="text"
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-teal/50"
            placeholder="e.g. Critical — Error or Terminated"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={ALERT_LIMITS.MAX_RULE_NAME_LENGTH}
          />
        </div>

        {/* Trigger statuses */}
        <div className="mb-4">
          <label className="block text-sm font-medium text-card-foreground mb-1.5">
            Trigger when status changes to:
          </label>
          <div className="flex flex-wrap gap-2">
            {DESKTOP_STATUSES.map((s) => (
              <button
                key={s.value}
                type="button"
                className={cn(
                  "rounded-full px-3 py-1 text-xs font-medium border transition-colors",
                  triggerStatuses.includes(s.value)
                    ? "border-teal bg-teal/10 text-teal"
                    : "border-border bg-background text-muted-foreground hover:border-teal/50"
                )}
                onClick={() => toggleStatus(s.value)}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>

        {/* Severity */}
        <div className="mb-4">
          <label className="block text-sm font-medium text-card-foreground mb-1.5">
            Alert Severity
          </label>
          <div className="flex gap-3">
            {SEVERITIES.map((s) => (
              <label
                key={s.value}
                className="flex items-center gap-2 cursor-pointer"
              >
                <input
                  type="radio"
                  name="severity"
                  value={s.value}
                  checked={severity === s.value}
                  onChange={() => setSeverity(s.value)}
                  className="accent-teal"
                />
                <span className={cn("text-sm font-medium", s.color)}>
                  {s.label}
                </span>
              </label>
            ))}
          </div>
        </div>

        {/* Cooldown */}
        <div className="mb-4">
          <label className="block text-sm font-medium text-card-foreground mb-1.5">
            Cooldown (minutes)
            <span className="ml-1 text-xs text-muted-foreground font-normal">
              optional — minimum time between duplicate alerts
            </span>
          </label>
          <input
            type="number"
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-teal/50"
            placeholder={String(ALERT_LIMITS.ALERT_DEDUP_COOLDOWN_MINUTES)}
            value={cooldownMinutes}
            onChange={(e) => setCooldownMinutes(e.target.value)}
            min={0}
            max={1440}
          />
        </div>

        {/* Enabled toggle */}
        <div className="mb-6 flex items-center justify-between">
          <span className="text-sm font-medium text-card-foreground">
            Rule Enabled
          </span>
          <button
            type="button"
            className="relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none"
            style={{
              backgroundColor: enabled
                ? "var(--color-teal, #14b8a6)"
                : "var(--color-muted, #e2e8f0)",
            }}
            onClick={() => setEnabled(!enabled)}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                enabled ? "translate-x-5.5" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {/* Actions */}
        <div className="flex items-center justify-end gap-3">
          <button
            className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
            onClick={() => onOpenChange(false)}
            disabled={isPending}
          >
            Cancel
          </button>
          <button
            className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
            onClick={handleSubmit}
            disabled={isPending}
          >
            {isPending
              ? isEdit
                ? "Saving..."
                : "Creating..."
              : isEdit
                ? "Save Changes"
                : "Create Rule"}
          </button>
        </div>
      </div>
    </div>
  );
}
