package main

import (
	"context"
	"strings"
)

// ──────────────────────────── Active Directory cleanup ────────────────────────────
//
// When a domain-joined desktop is hard-deleted, its AD *computer account* must be
// removed or it leaks: a stale, still-enabled machine object is clutter, an attack
// surface, and it blocks re-creating a desktop with the same name.
//
// adRemoveComputer is BEST-EFFORT and GATED behind AGENT_AD_CLEANUP_ENABLED. It uses
// ADSI / System.DirectoryServices (always present on a domain-joined Windows host)
// rather than the RSAT ActiveDirectory module, which is not installed on Hyper-V
// hosts by default. The agent's service account must have delete rights on the OU.
// A failure here NEVER fails the VM delete — we log loud and move on, because a
// transient AD outage must not block freeing a desktop slot.
//
// computerName is the VM name, which for desktops equals the guest ComputerName. It
// is always pre-validated to [A-Za-z0-9-], so it carries no LDAP-filter metachars.
func (a *agent) adRemoveComputer(computerName string) {
	if !a.adCleanupEnabled {
		return
	}
	if err := validateVmName(computerName); err != nil {
		logLine("warn", "AD: refusing to remove invalid computer name", map[string]any{"name": computerName})
		return
	}
	script := `
$name = '` + psEscape(computerName) + `'
$s = New-Object System.DirectoryServices.DirectorySearcher
$s.Filter = "(&(objectClass=computer)(cn=$name))"
$r = $s.FindOne()
if (-not $r) { 'notfound'; return }
$c = $r.GetDirectoryEntry()
$c.DeleteTree()
'ok'
`
	out, err := psExec(context.Background(), script, PSQueryTimeout)
	if err != nil {
		logLine("warn", "AD cleanup failed (continuing — VM delete not blocked)",
			map[string]any{"computer": computerName, "error": err.Error()})
		return
	}
	switch strings.TrimSpace(out) {
	case "ok":
		logLine("info", "AD computer account removed", map[string]any{"computer": computerName})
	case "notfound":
		logLine("info", "AD computer account not found (already gone)", map[string]any{"computer": computerName})
	default:
		logLine("warn", "AD cleanup: unexpected result", map[string]any{"computer": computerName, "out": strings.TrimSpace(out)})
	}
}
