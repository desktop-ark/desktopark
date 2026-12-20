"use client";

import { ConfirmDialog } from "@/app/components/ui/confirm-dialog";

interface RoleChangeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  memberEmail: string;
  currentRole: string;
  newRole: string;
  onConfirm: () => void;
}

export function RoleChangeDialog({
  open,
  onOpenChange,
  memberEmail,
  currentRole,
  newRole,
  onConfirm,
}: RoleChangeDialogProps) {
  const isPromotion = newRole === "admin";

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={isPromotion ? "Promote to Admin" : "Change to Member"}
      description={
        isPromotion
          ? `Are you sure you want to promote ${memberEmail} to admin? They will be able to manage members, desktops, and workspace settings.`
          : `Are you sure you want to change ${memberEmail} from admin to member? They will lose admin privileges.`
      }
      confirmLabel={isPromotion ? "Promote" : "Change Role"}
      variant={isPromotion ? "default" : "destructive"}
      onConfirm={onConfirm}
    />
  );
}
