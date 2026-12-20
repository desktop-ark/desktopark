"use client";

import { useState } from "react";
import { Image as ImageIcon, Plus } from "lucide-react";
import { PageHeader } from "../components/page-header";
import { DataTable, type Column } from "../components/data-table";
import { StatusBadge } from "../components/status-badge";
import { EmptyState } from "../components/empty-state";
import {
  useCapabilities,
  useAwsImages,
  useAzureGalleryImages,
  useCreateAwsImage,
  useDesktops,
} from "@/lib/hooks/use-desktops";
import type { AwsWorkspaceImage, AzureGalleryImage } from "@/lib/providers/types";

// ---------------------------------------------------------------------------
// AWS — custom WorkSpace images
// ---------------------------------------------------------------------------

/** Map AWS image state to a StatusBadge-friendly string */
function mapAwsImageStatus(state: string): string {
  switch (state) {
    case "AVAILABLE": return "Active";
    case "PENDING": return "Warning";
    case "ERROR": return "Offline";
    default: return state;
  }
}

const awsImageColumns: Column<AwsWorkspaceImage>[] = [
  {
    key: "name",
    header: "Image Name",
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
    key: "operatingSystem",
    header: "OS",
    sortable: true,
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.operatingSystem}</span>
    ),
  },
  {
    key: "state",
    header: "State",
    sortable: true,
    render: (row) => <StatusBadge status={mapAwsImageStatus(row.state)} />,
  },
  {
    key: "createdTime",
    header: "Created",
    sortable: true,
    className: "hidden sm:table-cell",
    render: (row) => (
      <span className="text-xs text-muted-foreground">
        {row.createdTime ? new Date(row.createdTime).toLocaleDateString() : "—"}
      </span>
    ),
  },
  {
    key: "ownerAccountId",
    header: "Owner",
    className: "hidden md:table-cell",
    render: (row) => (
      <span className="font-mono text-xs text-muted-foreground">{row.ownerAccountId}</span>
    ),
  },
  {
    key: "id",
    header: "Image ID",
    className: "hidden lg:table-cell",
    render: (row) => (
      <span className="font-mono text-xs text-muted-foreground">{row.id}</span>
    ),
  },
];

function AwsImagesView() {
  const { data: images = [], isLoading } = useAwsImages();
  const { data: desktops = [] } = useDesktops();
  const createImage = useCreateAwsImage();
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [selectedWorkspace, setSelectedWorkspace] = useState("");
  const [imageName, setImageName] = useState("");
  const [imageDescription, setImageDescription] = useState("");

  const availableDesktops = desktops.filter((d) => d.status === "running");

  const handleCreate = () => {
    if (!selectedWorkspace || !imageName.trim()) return;
    createImage.mutate(
      { workspaceId: selectedWorkspace, name: imageName.trim(), description: imageDescription.trim() },
      {
        onSuccess: () => {
          setShowCreateDialog(false);
          setSelectedWorkspace("");
          setImageName("");
          setImageDescription("");
        },
      }
    );
  };

  const resetCreateDialog = () => {
    setShowCreateDialog(false);
    setSelectedWorkspace("");
    setImageName("");
    setImageDescription("");
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="WorkSpace Images"
        description="Custom images created from existing workspaces"
        actions={
          <button
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
            onClick={() => setShowCreateDialog(true)}
          >
            <Plus className="h-3.5 w-3.5" />
            Create Custom Image
          </button>
        }
      />

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
        </div>
      ) : images.length > 0 ? (
        <DataTable
          columns={awsImageColumns}
          data={images}
          keyExtractor={(img) => img.id}
          emptyMessage="No custom images found"
        />
      ) : (
        <EmptyState
          icon={ImageIcon}
          title="No custom images"
          description="Create a custom image from a running workspace to use as a template for new bundles."
          action={
            <button
              className="rounded-lg bg-teal px-3 py-2 text-xs font-medium text-white hover:bg-teal/90 transition-colors"
              onClick={() => setShowCreateDialog(true)}
            >
              Create Custom Image
            </button>
          }
        />
      )}

      {/* Create Custom Image Dialog */}
      {showCreateDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="fixed inset-0 bg-black/60" onClick={resetCreateDialog} />
          <div className="relative z-10 w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-lg mx-4">
            <h3 className="text-lg font-semibold text-card-foreground">
              Create Custom Image
            </h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Create a new image from a running workspace.
            </p>

            <div className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Source Workspace
                </label>
                <select
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  value={selectedWorkspace}
                  onChange={(e) => setSelectedWorkspace(e.target.value)}
                >
                  <option value="">Select a workspace...</option>
                  {availableDesktops.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.id})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Image Name
                </label>
                <input
                  type="text"
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  placeholder="e.g. dev-team-golden-image"
                  value={imageName}
                  onChange={(e) => setImageName(e.target.value)}
                  maxLength={255}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-muted-foreground mb-1">
                  Description
                </label>
                <textarea
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring resize-none"
                  placeholder="Optional description for this image"
                  value={imageDescription}
                  onChange={(e) => setImageDescription(e.target.value)}
                  maxLength={2000}
                  rows={3}
                />
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                className="rounded-lg px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
                onClick={resetCreateDialog}
              >
                Cancel
              </button>
              <button
                className="rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal/90 transition-colors disabled:opacity-50"
                disabled={!selectedWorkspace || !imageName.trim() || createImage.isPending}
                onClick={handleCreate}
              >
                {createImage.isPending ? "Creating..." : "Create Image"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Azure — Compute Gallery images (read-only)
// ---------------------------------------------------------------------------

const azureImageColumns: Column<AzureGalleryImage>[] = [
  {
    key: "name",
    header: "Image Name",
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
    key: "galleryName",
    header: "Gallery",
    sortable: true,
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.galleryName}</span>
    ),
  },
  {
    key: "osType",
    header: "OS Type",
    sortable: true,
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.osType}</span>
    ),
  },
  {
    key: "osState",
    header: "OS State",
    sortable: true,
    className: "hidden sm:table-cell",
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.osState}</span>
    ),
  },
  {
    key: "location",
    header: "Location",
    sortable: true,
    className: "hidden md:table-cell",
    render: (row) => (
      <span className="text-xs text-muted-foreground">{row.location}</span>
    ),
  },
];

function AzureImagesView() {
  const { data: images = [], isLoading } = useAzureGalleryImages();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Gallery Images"
        description="Azure Compute Gallery images available for provisioning session hosts"
      />

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
        </div>
      ) : images.length > 0 ? (
        <DataTable
          columns={azureImageColumns}
          data={images}
          keyExtractor={(img) => img.id}
          emptyMessage="No gallery images found"
        />
      ) : (
        <EmptyState
          icon={ImageIcon}
          title="No gallery images"
          description="No images found in your Azure Compute Gallery. Manage gallery images in the Azure Portal."
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main page — dispatches to provider-specific view
// ---------------------------------------------------------------------------

export default function ImagesPage() {
  const { data: capabilities } = useCapabilities();

  if (!capabilities) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
      </div>
    );
  }

  if (capabilities.providerType === "aws-workspaces") {
    return <AwsImagesView />;
  }

  if (capabilities.providerType === "azure-avd") {
    return <AzureImagesView />;
  }

  // Unconfigured — shouldn't reach this page (no sidebar link)
  return (
    <EmptyState
      icon={ImageIcon}
      title="Images not available"
      description="Image management is not available for your current provider."
    />
  );
}
