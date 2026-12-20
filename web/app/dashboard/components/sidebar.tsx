"use client";

import { useState, useMemo } from "react";
import Link from "next/link";
import NextImage from "next/image";
import { usePathname } from "next/navigation";
import {
  Monitor,
  LayoutGrid,
  Shield,
  Settings,
  Menu,
  X,
  Package,
  Layers,
  Image,
  Bell,
  Users,
  Plug,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useCapabilities } from "@/lib/hooks/use-desktops";
import { ConnectDialog } from "@/app/dashboard/desktops/connect-dialog";

interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  newTab?: boolean;
  /** Opens the Quick Connect dialog in-place instead of navigating. */
  action?: "quick-connect";
}

/** Shared nav-row styling for both <Link> items and action buttons. */
function navItemClass(isActive: boolean) {
  return cn(
    "flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors",
    isActive
      ? "bg-sidebar-accent text-sidebar-accent-foreground border-l-2 border-sidebar-primary"
      : "text-sidebar-foreground hover:bg-sidebar-accent/50 hover:text-sidebar-accent-foreground"
  );
}

/** Map icon name strings from provider capabilities to Lucide components */
const ICON_MAP: Record<string, LucideIcon> = {
  Shield,
  Package,
  Layers,
  Monitor,
  LayoutGrid,
  Image,
};

/** Fixed nav items always shown */
const FIXED_NAV: NavItem[] = [
  { label: "Desktops", href: "/dashboard/desktops", icon: Monitor },
  { label: "Sessions", href: "/dashboard/sessions", icon: Users },
  { label: "Alerts", href: "/dashboard/alerts", icon: Bell },
  { label: "Test Connect", href: "/connect/test", icon: Plug, action: "quick-connect" },
  { label: "Settings", href: "/dashboard/settings", icon: Settings },
];

function NavLink({
  item,
  isActive,
  onClick,
}: {
  item: NavItem;
  isActive: boolean;
  onClick?: () => void;
}) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      onClick={onClick}
      {...(item.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className={navItemClass(isActive)}
    >
      <Icon className="h-4 w-4 shrink-0" />
      <span>{item.label}</span>
    </Link>
  );
}

export function Sidebar() {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [showQuickConnect, setShowQuickConnect] = useState(false);
  const { data: capabilities } = useCapabilities();

  const allNavItems = useMemo(() => {
    // Not set up yet: show ONLY the setup route (plus Settings so an admin can
    // still reach members/security). Every other page reads from a provider this
    // workspace does not have, so listing them would just be a row of empty
    // states pointing nowhere useful.
    if (capabilities && !capabilities.configured) {
      return [
        { label: "Set up workspace", href: "/dashboard/setup", icon: Plug },
        { label: "Settings", href: "/dashboard/settings", icon: Settings },
      ] as NavItem[];
    }

    const items: NavItem[] = [...FIXED_NAV];

    if (!capabilities || !capabilities.configured) return items;

    // Insert conditional items after Sessions and before Alerts
    const insertIndex = 2; // After Desktops + Sessions
    const conditionalItems: NavItem[] = [];

    // Applications — shown when provider supports publishing apps
    if (capabilities.canPublishApps) {
      conditionalItems.push({
        label: "Applications",
        href: "/dashboard/applications",
        icon: LayoutGrid,
      });
    }

    // Provider-specific admin sections from capabilities
    for (const section of capabilities.adminSections ?? []) {
      const icon = ICON_MAP[section.icon] ?? Monitor;
      conditionalItems.push({
        label: section.label,
        href: section.href,
        icon,
      });
    }

    items.splice(insertIndex, 0, ...conditionalItems);
    return items;
  }, [capabilities]);

  const navItems = allNavItems;

  const isActive = (href: string) => {
    if (href === "/dashboard") return pathname === "/dashboard";
    return pathname.startsWith(href);
  };

  const sidebarContent = (
    <div className="flex h-full flex-col bg-sidebar-background">
      {/* Logo */}
      <div className="flex items-center gap-2.5 px-4 py-5 border-b border-sidebar-border">
        <NextImage src="/logoNoBak.png" alt="DesktopArk" width={217} height={197} className="h-7 w-auto" />
        <span className="text-lg font-bold text-white tracking-tight">
          DesktopArk
        </span>
      </div>

      {/* Nav links */}
      <nav className="flex-1 space-y-1 px-3 py-4">
        {navItems.map((item) =>
          item.action === "quick-connect" ? (
            <button
              key={item.label}
              type="button"
              onClick={() => {
                setShowQuickConnect(true);
                setMobileOpen(false);
              }}
              className={navItemClass(false)}
            >
              <item.icon className="h-4 w-4 shrink-0" />
              <span>{item.label}</span>
            </button>
          ) : (
            <NavLink
              key={item.href}
              item={item}
              isActive={isActive(item.href)}
              onClick={() => setMobileOpen(false)}
            />
          )
        )}
      </nav>

      {/* AGPL-3.0 §13 source offer — /source redirects to this version's source */}
      <div className="px-4 py-3 border-t border-sidebar-border text-xs text-sidebar-foreground/60">
        Open source (AGPL-3.0) ·{" "}
        <a
          href="/source"
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2 hover:text-sidebar-foreground"
        >
          Source code
        </a>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden lg:fixed lg:inset-y-0 lg:z-40 lg:flex lg:w-60 lg:flex-col">
        {sidebarContent}
      </aside>

      {/* Mobile hamburger button */}
      <button
        className="fixed top-3 left-3 z-50 lg:hidden rounded-lg bg-sidebar-background p-2 text-sidebar-foreground shadow-lg"
        onClick={() => setMobileOpen(true)}
        aria-label="Open navigation"
      >
        <Menu className="h-5 w-5" />
      </button>

      {/* Mobile overlay */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={() => setMobileOpen(false)}
          />
          <div className="fixed inset-y-0 left-0 w-60 shadow-xl">
            <button
              className="absolute top-3 right-3 z-10 rounded-lg p-1.5 text-sidebar-foreground hover:bg-sidebar-accent"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation"
            >
              <X className="h-4 w-4" />
            </button>
            {sidebarContent}
          </div>
        </div>
      )}

      {/* Quick Connect launcher — a dialog (host + creds) that spawns the session
          tab, instead of navigating to the full-page form. */}
      <ConnectDialog
        open={showQuickConnect}
        desktopId={null}
        hostEditable
        onClose={() => setShowQuickConnect(false)}
      />
    </>
  );
}
