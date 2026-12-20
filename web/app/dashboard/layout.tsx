"use client";

import { useSession } from "next-auth/react";
import { Sidebar } from "./components/sidebar";
import { Header } from "./components/header";
import { CreateWorkspaceDialog } from "./components/create-workspace-dialog";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { data: session, status } = useSession();

  // While session is loading, show a minimal skeleton to avoid flash
  if (status === "loading") {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-teal border-t-transparent" />
      </div>
    );
  }

  // User has no workspace — show creation dialog, don't render dashboard children
  if (!session?.workspaceId) {
    return (
      <div className="min-h-screen bg-background">
        <CreateWorkspaceDialog />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <div className="lg:pl-60">
        <Header />
        <main className="p-4 sm:p-6 max-w-7xl mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
