"use client";

import { useQuery } from "@tanstack/react-query";
import { Package } from "lucide-react";
import { PageHeader } from "../components/page-header";
import { DataTable, type Column } from "../components/data-table";
import { EmptyState } from "../components/empty-state";
import type { AwsBundle } from "@/lib/providers/types";

const bundleColumns: Column<AwsBundle>[] = [
  {
    key: "name",
    header: "Bundle Name",
    sortable: true,
    render: (row) => (
      <div>
        <span className="font-medium">{row.name}</span>
        <p className="text-xs text-muted-foreground truncate max-w-[250px]">
          {row.description}
        </p>
      </div>
    ),
  },
  {
    key: "computeType",
    header: "Compute",
    sortable: true,
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.computeType}</span>
    ),
  },
  {
    key: "rootStorage",
    header: "Root Storage",
    sortable: true,
    className: "hidden sm:table-cell",
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.rootStorage} GB</span>
    ),
  },
  {
    key: "userStorage",
    header: "User Storage",
    sortable: true,
    className: "hidden sm:table-cell",
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.userStorage} GB</span>
    ),
  },
  {
    key: "id",
    header: "Bundle ID",
    className: "hidden md:table-cell",
    render: (row) => (
      <span className="font-mono text-xs text-muted-foreground">{row.id}</span>
    ),
  },
];

export default function BundlesPage() {
  const { data: bundles = [], isLoading } = useQuery({
    queryKey: ["aws", "bundles"],
    queryFn: async () => {
      const res = await fetch("/api/provider/aws/bundles");
      if (!res.ok) throw new Error(`API error (${res.status})`);
      return res.json() as Promise<AwsBundle[]>;
    },
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="WorkSpace Bundles"
        description="Available workspace bundles for creating new desktops"
      />

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
        </div>
      ) : bundles.length > 0 ? (
        <DataTable
          columns={bundleColumns}
          data={bundles}
          keyExtractor={(b) => b.id}
          emptyMessage="No bundles available"
        />
      ) : (
        <EmptyState
          icon={Package}
          title="No bundles available"
          description="No workspace bundles were found in your AWS account."
        />
      )}
    </div>
  );
}
