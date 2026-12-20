package main

import (
	"context"
	"strings"
)

// ──────────────────────────── Domain cluster discovery (read-only) ────────────────────────────
//
// discoverDomainClusters enumerates EVERY failover cluster registered in the agent's AD
// domain — not just the one this agent manages. (Get-Cluster).Name (see resolveClusterID)
// returns only the LOCAL cluster; `Get-Cluster -Domain` asks AD for all of them, so the
// control plane can surface clusters that have NO agent yet ("not onboarded") for an
// operator to see before deploying one.
//
// Runs LOCALLY on the (domain-joined) agent host — the same place gatherSnapshot's
// Get-ClusterNode runs — so it needs the FailoverClustering RSAT module + DC line of sight,
// both already required for the agent. It is NEVER shipped to a cluster node (a domain-wide
// AD read has nothing to do with any single node).
//
// Read-only and best-effort: any failure (module missing, no DC, not domain-joined) logs a
// warning, returns nil, and never blocks the check-in. Names come back one-per-line to
// sidestep PowerShell 5.1's single-element-array JSON collapse.
func (a *agent) discoverDomainClusters(ctx context.Context) []string {
	const script = `
$d = (Get-CimInstance Win32_ComputerSystem).Domain
if (-not $d) { throw "host is not domain-joined" }
Get-Cluster -Domain $d -ErrorAction Stop | ForEach-Object { $_.Name }
`
	out, err := psExec(ctx, script, PSQueryTimeout)
	if err != nil {
		logLine("warn", "domain cluster discovery failed (checking in without it)", map[string]any{"error": err.Error()})
		return nil
	}
	seen := map[string]bool{}
	names := make([]string, 0)
	for _, line := range strings.Split(out, "\n") {
		n := strings.TrimSpace(line)
		if n == "" || seen[strings.ToLower(n)] {
			continue
		}
		seen[strings.ToLower(n)] = true
		names = append(names, n)
		if len(names) >= MaxDiscoveredClusters {
			logLine("warn", "domain cluster discovery hit the cap — extra clusters dropped", map[string]any{"cap": MaxDiscoveredClusters})
			break
		}
	}
	return names
}
