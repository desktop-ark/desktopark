"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import { AlertsTab } from "./alerts-tab";
import { RulesTab } from "./rules-tab";

type Tab = "alerts" | "rules";

export default function AlertsPage() {
  const [activeTab, setActiveTab] = useState<Tab>("alerts");

  return (
    <div className="space-y-6">
      {/* Tab bar */}
      <div className="flex gap-1 rounded-lg bg-muted p-1 w-fit">
        {([
          { key: "alerts" as const, label: "Alerts" },
          { key: "rules" as const, label: "Rules" },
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

      {/* Tab content */}
      {activeTab === "alerts" ? <AlertsTab /> : <RulesTab />}
    </div>
  );
}
