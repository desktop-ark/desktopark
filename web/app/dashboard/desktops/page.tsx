"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { DesktopsTab } from "./desktops-tab";
import { AccessTab } from "./access-tab";
import { JobsTab } from "./jobs-tab";
import { useCapabilities } from "@/lib/hooks/use-desktops";

type Tab = "desktops" | "jobs" | "access";

export default function DesktopsPage() {
  const [activeTab, setActiveTab] = useState<Tab>("desktops");
  const router = useRouter();
  const { data: capabilities } = useCapabilities();

  // /dashboard lands here, so this is where a brand-new workspace arrives. With
  // no provider chosen, every tab below reads from something that does not
  // exist — send them to setup rather than to three empty states. Only redirect
  // once capabilities have loaded; `undefined` means "not known yet".
  useEffect(() => {
    if (capabilities && !capabilities.configured) {
      router.replace("/dashboard/setup");
    }
  }, [capabilities, router]);

  return (
    <div className="space-y-6">
      {/* In-page tab bar — walk up the hierarchy from desktops to the cluster */}
      <div className="flex gap-1 rounded-lg bg-muted p-1 w-fit">
        {([
          { key: "desktops" as const, label: "Desktops" },
          { key: "jobs" as const, label: "Activity" },
          { key: "access" as const, label: "Access" },
        ]).map((tab) => (
          <button
            key={tab.key}
            className={cn(
              "rounded-md px-4 py-2 text-sm font-medium transition-colors",
              activeTab === tab.key
                ? "bg-card text-card-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Tab content — each tab lives in its own file to keep them small */}
      {activeTab === "desktops" ? (
        <DesktopsTab />
      ) : activeTab === "jobs" ? (
        <JobsTab />
      ) : (
        <AccessTab />
      )}
    </div>
  );
}
