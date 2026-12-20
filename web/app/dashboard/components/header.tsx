"use client";

import { useState, useRef, useEffect } from "react";
import { usePathname } from "next/navigation";
import { signOut } from "next-auth/react";
import { useSession } from "next-auth/react";
import { Circle, LogOut, Settings } from "lucide-react";
import { cn } from "@/lib/utils";
import { NotificationBell } from "./notification-bell";
import { ThemeToggle } from "@/app/components/ui/theme-toggle";
import { ConfirmDialog } from "@/app/components/ui/confirm-dialog";
import { WorkspaceSwitcher } from "@/app/components/ui/workspace-switcher";
import { CreateWorkspaceDialog } from "./create-workspace-dialog";
import { useSwitchWorkspace } from "@/lib/hooks/use-workspaces";
import { useCapabilities } from "@/lib/hooks/use-desktops";

const pageTitles: Record<string, { title: string; description: string }> = {
  "/dashboard": {
    title: "Overview",
    description: "Your virtual desktop infrastructure at a glance",
  },
  "/dashboard/applications": {
    title: "Applications",
    description: "Published apps and desktops",
  },
  "/dashboard/settings": {
    title: "Settings",
    description: "Provider connection and configuration",
  },
  "/dashboard/alerts": {
    title: "Alerts",
    description: "Desktop status change notifications and rules",
  },
};

export function Header() {
  const pathname = usePathname();
  const { data: session } = useSession();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [showCreateWorkspace, setShowCreateWorkspace] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const { switchWorkspace } = useSwitchWorkspace();

  const page = pageTitles[pathname] ?? {
    title: "Dashboard",
    description: "",
  };

  const userEmail = session?.user?.email ?? "";
  const userRole = (session as any)?.orgRole ?? "member";

  // Close dropdown on outside click
  useEffect(() => {
    if (!menuOpen) return;
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [menuOpen]);

  // Close dropdown on route change
  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  const { data: capabilities } = useCapabilities();
  const connectionStatus: "connected" | "disconnected" = capabilities?.configured ? "connected" : "disconnected";

  return (
    <>
      <header className="sticky top-0 z-30 border-b border-border bg-background/80 backdrop-blur-sm">
        <div className="flex h-14 items-center justify-between px-4 sm:px-6">
          {/* Left: page info (offset for mobile hamburger) */}
          <div className="pl-10 lg:pl-0">
            <h1 className="text-lg font-semibold text-foreground">
              {page.title}
            </h1>
            {page.description && (
              <p className="hidden sm:block text-xs text-muted-foreground -mt-0.5">
                {page.description}
              </p>
            )}
          </div>

          {/* Right: connection + user */}
          <div className="flex items-center gap-4">
            {/* Connection status */}
            <div className="hidden sm:flex items-center gap-1.5 text-xs text-muted-foreground">
              <Circle
                className={cn(
                  "h-2.5 w-2.5 fill-current",
                  connectionStatus === "connected"
                    ? "text-emerald-500"
                    : "text-red-500"
                )}
              />
              <span>
                {connectionStatus === "connected" ? "Connected" : "Disconnected"}
              </span>
            </div>

            {/* Theme toggle */}
            <ThemeToggle />

            {/* Notifications */}
            <NotificationBell />

            {/* User menu */}
            <div className="relative" ref={menuRef}>
              <button
                onClick={() => setMenuOpen((prev) => !prev)}
                className="h-8 w-8 rounded-full bg-teal text-white text-sm font-semibold flex items-center justify-center hover:bg-teal/90 transition-colors"
                title={userEmail}
              >
                {(userEmail?.[0] ?? "?").toUpperCase()}
              </button>

              {/* Dropdown */}
              {menuOpen && (
                <div className="absolute right-0 mt-2 w-64 rounded-xl border border-border bg-card shadow-lg py-1 z-50">
                  {/* User info */}
                  <div className="px-4 py-3 border-b border-border">
                    <p className="text-sm font-medium text-card-foreground truncate">
                      {session?.user?.name || userEmail}
                    </p>
                    {session?.user?.name && (
                      <p className="text-xs text-muted-foreground truncate mt-0.5">
                        {userEmail}
                      </p>
                    )}
                    <span className="inline-block mt-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground bg-muted rounded px-1.5 py-0.5">
                      {userRole}
                    </span>
                  </div>

                  {/* Workspace switcher — only fetches while the menu is open */}
                  <WorkspaceSwitcher
                    currentWorkspaceId={(session as any)?.workspaceId ?? null}
                    enabled={menuOpen}
                    onSwitched={() => setMenuOpen(false)}
                    onCreateNew={() => {
                      setMenuOpen(false);
                      setShowCreateWorkspace(true);
                    }}
                  />

                  {/* Menu items */}
                  <div className="py-1">
                    <a
                      href="/dashboard/settings"
                      className="flex items-center gap-3 px-4 py-2 text-sm text-card-foreground hover:bg-muted transition-colors"
                    >
                      <Settings className="h-4 w-4 text-muted-foreground" />
                      Settings
                    </a>
                    <button
                      onClick={() => {
                        setMenuOpen(false);
                        setConfirmSignOut(true);
                      }}
                      className="flex w-full items-center gap-3 px-4 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-muted transition-colors"
                    >
                      <LogOut className="h-4 w-4" />
                      Sign out
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <ConfirmDialog
        open={confirmSignOut}
        onOpenChange={setConfirmSignOut}
        title="Sign out"
        description="Are you sure you want to sign out?"
        confirmLabel="Sign out"
        variant="destructive"
        onConfirm={() => signOut({ callbackUrl: "/" })}
      />

      {showCreateWorkspace && (
        <CreateWorkspaceDialog
          dismissable
          title="Create a new workspace"
          description="Give your new workspace a name. You'll be switched into it once it's created."
          onClose={() => setShowCreateWorkspace(false)}
          onCreated={async (ws) => {
            setShowCreateWorkspace(false);
            // Land in the fresh workspace (validates membership, clears cache, reloads).
            await switchWorkspace(ws.id);
          }}
        />
      )}
    </>
  );
}
