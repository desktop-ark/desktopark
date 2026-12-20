"use client";

import { useState } from "react";
import { DataTable, type Column } from "@/app/components/ui/data-table";
import { StatusBadge } from "@/app/components/ui/status-badge";
import { ConfirmDialog } from "@/app/components/ui/confirm-dialog";
import { DropdownMenu } from "@/app/components/ui/dropdown-menu";
import { RoleChangeDialog } from "./role-change-dialog";
import { UserMinus, UserPlus, ShieldCheck, Shield } from "lucide-react";
import type { Member } from "./use-members";

interface MemberTableProps {
  members: Member[];
  isAdmin: boolean;
  onChangeRole: (memberId: string, role: string) => void;
  onRemove: (memberId: string) => void;
  onReactivate: (email: string, role: string) => void;
}

export function MemberTable({ members, isAdmin, onChangeRole, onRemove, onReactivate }: MemberTableProps) {
  const [roleChangeTarget, setRoleChangeTarget] = useState<Member | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Member | null>(null);
  const [reactivateTarget, setReactivateTarget] = useState<Member | null>(null);

  const roleBadge = (role: string) => (
    <span className={
      role === "admin"
        ? "inline-flex items-center gap-1 rounded-full bg-teal/10 text-teal px-2.5 py-0.5 text-xs font-medium"
        : "inline-flex items-center gap-1 rounded-full bg-muted text-muted-foreground px-2.5 py-0.5 text-xs font-medium"
    }>
      {role === "admin" ? <ShieldCheck className="h-3 w-3" /> : <Shield className="h-3 w-3" />}
      {role.charAt(0).toUpperCase() + role.slice(1)}
    </span>
  );

  const columns: Column<Member>[] = [
    {
      key: "user_email",
      header: "Email",
      sortable: true,
      render: (row) => (
        <span className="font-medium">{row.user_email}</span>
      ),
    },
    {
      key: "role",
      header: "Role",
      sortable: true,
      render: (row) => roleBadge(row.role),
    },
    {
      key: "status",
      header: "Status",
      sortable: true,
      render: (row) => <StatusBadge status={row.status} />,
    },
    {
      key: "joined_at",
      header: "Joined",
      sortable: true,
      render: (row) =>
        row.joined_at
          ? new Date(row.joined_at).toLocaleDateString()
          : "—",
    },
  ];

  // Add actions column for admins
  if (isAdmin) {
    columns.push({
      key: "actions",
      header: "",
      className: "w-12",
      render: (row) => (
        <div className="flex justify-end">
          {/* Role-change/remove only operate on active rows server-side (both
              routes filter status='active' and 404 otherwise), so an inactive
              row gets the one action that can actually succeed: reactivate. */}
          <DropdownMenu
            ariaLabel={`Actions for ${row.user_email}`}
            items={
              row.status === "active"
                ? [
                    {
                      label: row.role === "admin" ? "Change to Member" : "Promote to Admin",
                      icon:
                        row.role === "admin" ? (
                          <Shield className="h-4 w-4" />
                        ) : (
                          <ShieldCheck className="h-4 w-4" />
                        ),
                      onSelect: () => setRoleChangeTarget(row),
                    },
                    {
                      label: "Remove Member",
                      icon: <UserMinus className="h-4 w-4" />,
                      destructive: true,
                      onSelect: () => setRemoveTarget(row),
                    },
                  ]
                : [
                    {
                      label: "Reactivate Member",
                      icon: <UserPlus className="h-4 w-4" />,
                      onSelect: () => setReactivateTarget(row),
                    },
                  ]
            }
          />
        </div>
      ),
    });
  }

  return (
    <>
      <DataTable
        columns={columns}
        data={members}
        keyExtractor={(row) => row.id}
        emptyMessage="No members found"
      />

      {/* Role change dialog */}
      {roleChangeTarget && (
        <RoleChangeDialog
          open={!!roleChangeTarget}
          onOpenChange={(open) => !open && setRoleChangeTarget(null)}
          memberEmail={roleChangeTarget.user_email}
          currentRole={roleChangeTarget.role}
          newRole={roleChangeTarget.role === "admin" ? "member" : "admin"}
          onConfirm={() => {
            onChangeRole(
              roleChangeTarget.id,
              roleChangeTarget.role === "admin" ? "member" : "admin"
            );
            setRoleChangeTarget(null);
          }}
        />
      )}

      {/* Reactivate member dialog */}
      {reactivateTarget && (
        <ConfirmDialog
          open={!!reactivateTarget}
          onOpenChange={(open) => !open && setReactivateTarget(null)}
          title="Reactivate Member"
          description={`Restore ${reactivateTarget.user_email} to the workspace as ${reactivateTarget.role}? They will regain access immediately.`}
          confirmLabel="Reactivate"
          onConfirm={() => {
            onReactivate(reactivateTarget.user_email, reactivateTarget.role);
            setReactivateTarget(null);
          }}
        />
      )}

      {/* Remove member dialog */}
      {removeTarget && (
        <ConfirmDialog
          open={!!removeTarget}
          onOpenChange={(open) => !open && setRemoveTarget(null)}
          title="Remove Member"
          description={`Are you sure you want to remove ${removeTarget.user_email} from the workspace? They will lose access immediately.`}
          confirmLabel="Remove"
          variant="destructive"
          onConfirm={() => {
            onRemove(removeTarget.id);
            setRemoveTarget(null);
          }}
        />
      )}
    </>
  );
}
