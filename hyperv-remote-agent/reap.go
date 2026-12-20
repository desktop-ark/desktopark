package main

import (
	"context"
	"fmt"
	"regexp"
	"strings"
)

// ──────────────────────────── Orphan reap (host cleanup sweep) ────────────────────────────
//
// reap_orphans reclaims host DEBRIS a pool no longer owns: a leftover clone directory /
// VHDX from a failed clone (New-VHD can succeed, then a later step die — the ARK-013
// "file exists" loop), an orphaned VM, or a stale/Failed cluster role. It's the host half
// of the Purge button — the DB half soft-deletes the rows; this sweep frees the disk.
//
// SAFETY (four guards, all must hold before anything is touched):
//   1. PATTERN scope — only artifacts whose NAME matches the pool's naming_pattern regex,
//      under the agent's OWN vhdBasePath. Nothing else on the box is reachable — not the
//      customer's infra, not another pool with a different prefix.
//   2. KEEP-LIST — the control plane sends every name it still owns (available + in-flight +
//      being torn down). Anything matching the pattern but NOT on the list is debris. The
//      match is case-insensitive (Windows names are), so a case skew never reaps a live one.
//   3. GRACE — an artifact younger than max(job grace, ReapMinGraceMinutes) is skipped, so
//      an in-flight clone whose row isn't on the keep-list yet is never eaten mid-provision.
//      The agent floors the grace itself — a buggy 0 from the caller can't disable this.
//   4. CAP — at most ReapMaxPerRun reclaims per sweep (logged if exceeded); the rest come on
//      the next purge. Never an unbounded teardown loop.
//
// Reclaim REUSES the tested delete engine: a VM orphan goes through hardDeleteVm (VM +
// disks + cluster role, cross-node, off-node aware). A file-only orphan gets its stale
// role reaped + its directory removed. Removal is LOUD — a failure is reported (errors++),
// never swallowed, so a stuck file surfaces instead of silently lingering.

// reapResult is the sweep's tally, reported back to the control plane.
type reapResult struct {
	Scanned int // host artifacts matching the pattern
	Reaped  int // successfully reclaimed
	Skipped int // protected (on keep-list) / too young / beyond the per-run cap
	Errors  int // reclaim attempts that failed (surfaced, will retry next purge)
}

// reapVmCand / reapDirCand are the raw enumeration shapes (camelCase matches the PS JSON).
type reapVmCand struct {
	Name   string `json:"name"`
	VmId   string `json:"vmId"`
	AgeMin int    `json:"ageMin"`
}
type reapDirCand struct {
	Name   string `json:"name"`
	Dir    string `json:"dir"`
	AgeMin int    `json:"ageMin"`
}

// reapCandidate is a merged host artifact (a VM and/or a directory sharing one name).
type reapCandidate struct {
	name   string
	vmId   string // "" = no VM (file-only orphan)
	dir    string // "" = no directory (VM without our clone dir)
	ageMin int    // youngest of the VM / dir age → protects a recently-touched artifact
}

// reapNameLiteralRe bounds the literal parts of a naming pattern (defense-in-depth; the
// control plane validates naming_pattern too). Keeps a hand-crafted payload from smuggling
// regex metacharacters into the match through the {n} split.
var reapNameLiteralRe = regexp.MustCompile(`^[A-Za-z0-9._-]*$`)

// reapTokenRe matches the pattern's {n} / {n:03} index token (mirrors the control plane's).
var reapTokenRe = regexp.MustCompile(`\{n(?::\d{1,2})?\}`)

// patternToNameRegex turns a pool naming_pattern ("ARK-{n:03}") into an anchored .NET
// regex ("^ARK-\d+$") the guest -match uses to decide which host names belong to the pool.
func patternToNameRegex(pattern string) (string, error) {
	loc := reapTokenRe.FindStringIndex(pattern)
	if loc == nil {
		return "", fmt.Errorf("naming pattern %q has no {n} index token — cannot scope the sweep", pattern)
	}
	prefix, suffix := pattern[:loc[0]], pattern[loc[1]:]
	if reapTokenRe.MatchString(suffix) {
		return "", fmt.Errorf("naming pattern %q has more than one {n} token", pattern)
	}
	if !reapNameLiteralRe.MatchString(prefix) || !reapNameLiteralRe.MatchString(suffix) {
		return "", fmt.Errorf("naming pattern %q has unexpected characters in its literal parts", pattern)
	}
	if prefix == "" && suffix == "" {
		// A bare "{n}" would match ANY all-numeric dir under the base — too broad to reap safely.
		return "", fmt.Errorf("naming pattern %q has no literal prefix/suffix — too broad to reap safely", pattern)
	}
	return "^" + regexp.QuoteMeta(prefix) + `\d+` + regexp.QuoteMeta(suffix) + "$", nil
}

// reapOrphans runs one host cleanup sweep for a pool. Fails closed on a bad spec — never
// sweeps with a partial keep-list or an unscoped pattern.
func (a *agent) reapOrphans(ctx context.Context, spec reapSpec) (reapResult, error) {
	var res reapResult
	if strings.TrimSpace(spec.Pattern) == "" {
		return res, fmt.Errorf("reap spec missing naming pattern")
	}
	if len(spec.KeepNames) > ReapMaxKeepNames {
		// A keep-list bigger than we'll accept means a control-plane bug; refuse rather than
		// risk sweeping against a set we can't fully trust.
		return res, fmt.Errorf("reap keep-list too large (%d > %d) — refusing to sweep", len(spec.KeepNames), ReapMaxKeepNames)
	}
	nameRe, err := patternToNameRegex(spec.Pattern)
	if err != nil {
		return res, err
	}

	// Agent-enforced grace floor: never trust a caller's value below our own minimum, so a
	// buggy 0/negative can't reap an in-flight clone.
	grace := spec.GraceMinutes
	if grace < ReapMinGraceMinutes {
		grace = ReapMinGraceMinutes
	}

	// Case-insensitive keep-set (Windows VM/dir names are case-insensitive).
	keep := make(map[string]struct{}, len(spec.KeepNames))
	for _, n := range spec.KeepNames {
		keep[strings.ToLower(n)] = struct{}{}
	}

	candidates, err := a.gatherReapCandidates(ctx, nameRe)
	if err != nil {
		return res, err
	}
	res.Scanned = len(candidates)

	// Partition: an orphan is a candidate that's NOT on the keep-list AND older than grace.
	var orphans []reapCandidate
	for _, c := range candidates {
		if _, kept := keep[strings.ToLower(c.name)]; kept {
			res.Skipped++
			continue
		}
		if c.ageMin < grace {
			res.Skipped++
			continue
		}
		orphans = append(orphans, c)
	}

	// Cap the reclaim volume — the rest come on the next purge (logged, not dropped silently).
	if len(orphans) > ReapMaxPerRun {
		logLine("warn", "reap: more orphans than the per-run cap — reclaiming the first batch, rest come next purge", map[string]any{
			"found": len(orphans), "cap": ReapMaxPerRun,
		})
		res.Skipped += len(orphans) - ReapMaxPerRun
		orphans = orphans[:ReapMaxPerRun]
	}

	for _, o := range orphans {
		if a.reapOne(ctx, o) {
			res.Reaped++
		} else {
			res.Errors++
		}
	}
	return res, nil
}

// reapOne reclaims a single orphan. Returns true on success. A VM orphan goes through the
// full delete engine; a file-only orphan gets its stale role reaped + dir removed. Any
// failure is logged LOUD and returned as false (counted as an error, retried next sweep).
func (a *agent) reapOne(ctx context.Context, o reapCandidate) bool {
	if o.vmId != "" {
		name, disks, err := a.hardDeleteVm(ctx, o.vmId)
		if err != nil {
			logLine("error", "reap: VM teardown failed", map[string]any{"name": o.name, "vmId": o.vmId, "error": err.Error()})
			return false
		}
		logLine("info", "reap: reclaimed orphan VM", map[string]any{"name": name, "vmId": o.vmId, "disksRemoved": disks})
	} else {
		// File-only orphan: no VM matched the name, so reap any lingering (Failed) cluster role
		// by name before removing the directory (best-effort — a hold there would block the dir).
		a.removeClusterRoleByName(ctx, o.name)
	}
	// Remove the leftover directory (config + any VHDX the VM teardown didn't own). Skipped
	// when the candidate was a VM with no clone dir of ours.
	if o.dir != "" {
		if err := a.removeOrphanDir(ctx, o.dir); err != nil {
			logLine("error", "reap: orphan directory removal failed — surfacing (will retry next purge)", map[string]any{"name": o.name, "dir": o.dir, "error": err.Error()})
			return false
		}
		logLine("info", "reap: reclaimed orphan directory", map[string]any{"name": o.name, "dir": o.dir})
	}
	return true
}

// gatherReapCandidates enumerates host artifacts matching nameRe: VMs (host-side, fanned
// across up-nodes in cluster mode) and clone directories under vhdBasePath (shipped to the
// seed node in off-node mode, where the agent box can't see the CSV). Merged by name; a
// VM and its dir share one candidate, taking the YOUNGER age (so either being fresh protects it).
func (a *agent) gatherReapCandidates(ctx context.Context, nameRe string) ([]reapCandidate, error) {
	re := psEscape(nameRe)

	// VMs — host-side read, fan-out via -ComputerName in cluster mode (like gatherSnapshot).
	var vmEnum string
	if a.clusterEnabled {
		clusterArg := ""
		if a.clusterName != "" {
			clusterArg = fmt.Sprintf(" -Cluster '%s'", psEscape(a.clusterName))
		}
		vmEnum = fmt.Sprintf("$nodes = @(Get-ClusterNode%s | Where-Object { $_.State -eq 'Up' } | Select-Object -ExpandProperty Name)\n"+
			"$vms = @(Get-VM -ComputerName $nodes -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $re })", clusterArg)
	} else {
		vmEnum = "$vms = @(Get-VM -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $re })"
	}
	vmScript := fmt.Sprintf(`$re = '%s'
%s
$out = @($vms | ForEach-Object { [PSCustomObject]@{ name = $_.Name; vmId = $_.Id.ToString(); ageMin = [int]((Get-Date).ToUniversalTime() - $_.CreationTime.ToUniversalTime()).TotalMinutes } })
if ($out.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $out -Depth 5 -Compress }`, re, vmEnum)

	vms, err := psQueryListTimeout[reapVmCand](ctx, vmScript, PSSnapshotTimeout)
	if err != nil {
		return nil, fmt.Errorf("reap VM enumeration failed: %w", err)
	}

	// Clone directories under the base. Needs CSV access → ship to the seed node off-node.
	dirScript := fmt.Sprintf(`$base = '%s'
$re = '%s'
$out = @()
if (Test-Path -LiteralPath $base) {
    foreach ($d in @(Get-ChildItem -LiteralPath $base -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $re })) {
        $newest = $d.LastWriteTimeUtc
        foreach ($f in @(Get-ChildItem -LiteralPath $d.FullName -Recurse -File -ErrorAction SilentlyContinue)) {
            if ($f.LastWriteTimeUtc -gt $newest) { $newest = $f.LastWriteTimeUtc }
        }
        $ageMin = [int]((Get-Date).ToUniversalTime() - $newest).TotalMinutes
        $out += [PSCustomObject]@{ name = $d.Name; dir = $d.FullName; ageMin = $ageMin }
    }
}
if ($out.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $out -Depth 5 -Compress }`, psEscape(a.vhdBasePath), re)
	if a.remoteExec {
		wrapped, werr := a.wrapRemoteAuto(ctx, dirScript)
		if werr != nil {
			return nil, fmt.Errorf("reap directory enumeration: %w", werr)
		}
		dirScript = wrapped
	}
	dirs, err := psQueryListTimeout[reapDirCand](ctx, dirScript, PSSnapshotTimeout)
	if err != nil {
		return nil, fmt.Errorf("reap directory enumeration failed: %w", err)
	}

	// Merge by name (case-insensitive key). VM contributes vmId; dir contributes the path;
	// age is the minimum of the two so a fresh VM OR a fresh dir keeps the pair protected.
	byName := make(map[string]*reapCandidate)
	get := func(name string) *reapCandidate {
		k := strings.ToLower(name)
		if c, ok := byName[k]; ok {
			return c
		}
		c := &reapCandidate{name: name, ageMin: 1 << 30}
		byName[k] = c
		return c
	}
	for _, v := range vms {
		c := get(v.Name)
		c.vmId = v.VmId
		if v.AgeMin < c.ageMin {
			c.ageMin = v.AgeMin
		}
	}
	for _, d := range dirs {
		c := get(d.Name)
		c.dir = d.Dir
		if d.AgeMin < c.ageMin {
			c.ageMin = d.AgeMin
		}
	}

	out := make([]reapCandidate, 0, len(byName))
	for _, c := range byName {
		out = append(out, *c)
	}
	return out, nil
}

// removeOrphanDir dismounts any VHDX under the directory (a failed clone can leave one
// mounted) then removes the directory. LOUD: no -ErrorAction on Remove-Item, so a file
// still held (e.g. attached elsewhere) throws and is surfaced — never silently swallowed
// (the exact silent-fallback the old clone self-clean had). Shipped to the seed node
// off-node, where the CSV is mounted.
func (a *agent) removeOrphanDir(ctx context.Context, dir string) error {
	script := fmt.Sprintf(`$dir = '%s'
if (Test-Path -LiteralPath $dir) {
    foreach ($v in @(Get-ChildItem -LiteralPath $dir -Recurse -File -Filter *.vhdx -ErrorAction SilentlyContinue)) {
        Dismount-VHD -Path $v.FullName -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $dir -Recurse -Force
}`, psEscape(dir))
	if a.remoteExec {
		wrapped, werr := a.wrapRemoteAuto(ctx, script)
		if werr != nil {
			return werr
		}
		script = wrapped
	}
	return psMutateVoid(ctx, script)
}

// removeClusterRoleByName reaps a stale/Failed cluster group for a file-only orphan (no VM
// to key hardDeleteVm on). Runs FROM THE AGENT HOST via -Cluster, where FailoverClustering
// works (mirrors makeVmHighlyAvailable's purge). Best-effort — a file-only orphan rarely has
// a role; a hiccup is logged, never blocks the directory removal. No-op when not clustered.
func (a *agent) removeClusterRoleByName(ctx context.Context, name string) {
	if !a.clusterEnabled {
		return
	}
	clusterArg := ""
	if a.clusterName != "" {
		clusterArg = fmt.Sprintf(" -Cluster '%s'", psEscape(a.clusterName))
	}
	n := psEscape(name)
	script := fmt.Sprintf(`foreach ($g in @(Get-ClusterGroup%[1]s -ErrorAction SilentlyContinue | Where-Object { $_.GroupType -eq 'VirtualMachine' -and ($_.Name -eq '%[2]s' -or $_.Name -like '%[2]s (*') })) {
    Remove-ClusterGroup%[1]s -Name $g.Name -RemoveResources -Force -ErrorAction SilentlyContinue
}`, clusterArg, n)
	if err := psMutateVoid(ctx, script); err != nil {
		logLine("warn", "reap: cluster role reap failed (best-effort)", map[string]any{"name": name, "error": err.Error()})
	}
}
