import { useState } from "react";
import { Loader2, AlertCircle, Play } from "lucide-react";
import { useDesktops } from "@/hooks/use-desktops";
import { ConnectDialog } from "@/components/connect-dialog";
import type { Desktop, DesktopStatus } from "@/lib/types";

const STATUS_STYLES: Record<DesktopStatus, string> = {
  running: "bg-success/15 text-success",
  starting: "bg-aqua/15 text-aqua",
  stopping: "bg-aqua/15 text-aqua",
  provisioning: "bg-aqua/15 text-aqua",
  stopped: "bg-muted text-muted-foreground",
  error: "bg-danger/15 text-danger",
  terminated: "bg-danger/15 text-danger",
  unknown: "bg-muted text-muted-foreground",
};

function StatusPill({ status }: { status: DesktopStatus }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium capitalize ${
        STATUS_STYLES[status] ?? STATUS_STYLES.unknown
      }`}
    >
      {status}
    </span>
  );
}

interface DesktopListProps {
  /** Called once a session has launched (parent flips to the connected view). */
  onConnected: () => void;
}

/** The user's entitled desktops (server-filtered by workspace). Mirrors /web. */
export function DesktopList({ onConnected }: DesktopListProps) {
  const { data: desktops, isLoading, error } = useDesktops();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [selected, setSelected] = useState<Desktop | null>(null);

  function handleConnect(d: Desktop) {
    setSelected(d);
    setDialogOpen(true);
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-8 w-8 animate-spin text-ocean" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
        <AlertCircle className="h-10 w-10 text-danger" />
        <p className="text-sm text-muted-foreground">Couldn't load your desktops.</p>
      </div>
    );
  }

  return (
    <>
      <div className="ark-card overflow-hidden border border-border bg-card p-0 shadow-[var(--shadow-sm)]">
        <div className="max-h-[calc(100vh-220px)] overflow-y-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10 border-b border-border bg-muted/40">
              <tr>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">Desktop</th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">Status</th>
                <th className="hidden px-4 py-3 text-left font-medium text-muted-foreground sm:table-cell">
                  Sessions
                </th>
                <th className="px-4 py-3 text-right font-medium text-muted-foreground">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {desktops && desktops.length > 0 ? (
                desktops.map((d) => (
                  <tr key={d.id} className="transition-colors hover:bg-muted/20">
                    <td className="px-4 py-3">
                      <p className="font-medium text-card-foreground">{d.name}</p>
                      {d.description && (
                        <p className="text-xs text-muted-foreground">{d.description}</p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={d.status} />
                    </td>
                    <td className="hidden px-4 py-3 sm:table-cell">
                      <span className="text-card-foreground">{d.activeSessions}</span>
                      <span className="text-muted-foreground">/{d.maxSessions}</span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        onClick={() => handleConnect(d)}
                        disabled={d.status !== "running"}
                        className="ark-btn ark-btn--primary ark-btn--sm inline-flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Play className="h-3 w-3" />
                        Connect
                      </button>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={4} className="px-4 py-12 text-center text-muted-foreground">
                    No desktops assigned to you yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <ConnectDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        desktop={selected}
        onConnected={onConnected}
      />
    </>
  );
}
