"use client";

import { useState } from "react";
import { UserPlus } from "lucide-react";
import { EmptyState } from "@/app/components/ui/empty-state";
import { AlertBanner } from "@/app/components/ui/alert-banner";
import {
  useMembers,
  useInviteMember,
  useChangeRole,
  useRemoveMember,
} from "./use-members";
import { MemberTable } from "./member-table";
import { InviteDialog } from "./invite-dialog";

// Workspace member management, surfaced as a tab inside /dashboard/settings.
// Reuses the existing admin member-table + invite-dialog so there is a single
// source of truth for member UI. Admin-gated by the caller (server also
// enforces admin on every /api/admin/members call).
export function MembersTab({ isAdmin }: { isAdmin: boolean }) {
  const { data: members, isLoading } = useMembers();
  const inviteMutation = useInviteMember();
  const changeRoleMutation = useChangeRole();
  const removeMemberMutation = useRemoveMember();

  const [inviteOpen, setInviteOpen] = useState(false);

  const handleInvite = (email: string, role: string) => {
    inviteMutation.mutate(
      { email, role },
      { onSuccess: () => setInviteOpen(false) }
    );
  };

  // Reactivation reuses the add-member POST: the server UPSERTs on
  // (workspace_id, user_email) and flips status back to 'active'.
  const handleReactivate = (email: string, role: string) => {
    inviteMutation.mutate({ email, role });
  };

  // Mutations previously failed silently (dialog stayed open, row menu no-oped).
  // Surface whichever mutation last errored; invite errors render inside the
  // open dialog instead so they sit next to the form.
  const actionError =
    changeRoleMutation.error?.message ||
    removeMemberMutation.error?.message ||
    (!inviteOpen ? inviteMutation.error?.message : null);

  if (isLoading) {
    return <div className="h-64 rounded-xl border border-border bg-card animate-pulse" />;
  }

  const activeCount = members?.filter((m) => m.status === "active").length ?? 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-foreground">
          Active Members ({activeCount})
        </h3>
        {isAdmin && (
          <button
            className="flex items-center gap-2 rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors"
            onClick={() => setInviteOpen(true)}
          >
            <UserPlus className="h-4 w-4" />
            Add Member
          </button>
        )}
      </div>

      {actionError && (
        <AlertBanner variant="danger" title="Action failed" message={actionError} />
      )}

      {members && members.length > 0 ? (
        <MemberTable
          members={members}
          isAdmin={isAdmin}
          onChangeRole={(memberId, role) => changeRoleMutation.mutate({ memberId, role })}
          onRemove={(memberId) => removeMemberMutation.mutate(memberId)}
          onReactivate={handleReactivate}
        />
      ) : (
        <EmptyState
          title="No members yet"
          description="Add team members to get started."
        />
      )}

      <InviteDialog
        open={inviteOpen}
        onOpenChange={(open) => {
          // Clear a stale invite error so it doesn't linger in the banner
          // (or reappear in the dialog) after the user gives up.
          if (!open) inviteMutation.reset();
          setInviteOpen(open);
        }}
        onInvite={handleInvite}
        isPending={inviteMutation.isPending}
        serverError={inviteMutation.error?.message ?? null}
      />
    </div>
  );
}
