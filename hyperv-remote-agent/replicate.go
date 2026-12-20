package main

import (
	"context"
	"fmt"
	"strings"
)

// ──────────────────────────── Golden replication (cross-cluster copy) ────────────────────────────
//
// replicateGolden copies a golden parent VHDX onto THIS (the target) cluster's storage, so
// pools on this cluster can differencing-clone from a LOCAL parent (CSV is cluster-local —
// the base image on another cluster's CSV is unreachable). Driven by the replicate_golden
// job; called from a DETACHED goroutine (see executeReplicateGolden) with the long
// ReplicateTimeoutSecs ceiling, so a multi-GB copy blocks nothing.
//
// Transport is robocopy /Z (restartable): a kill (shutdown / timeout) leaves a partial that
// a re-claimed run resumes. The replica row stays 'replicating' (not clone-eligible) until
// the copy succeeds and the control plane flips it 'ready' — so a half-copied file is never
// booted from.
//
// SECURITY: the SOURCE may be a UNC (a one-time read that produces a LOCAL copy — NOT the
// boot parent, so the NTLM-relay-boot-disk risk doesn't apply), but the TARGET must be a
// LOCAL drive path. Both re-validated here (defense-in-depth; the control plane validated
// too). The node's WinRM identity / machine account needs read on the source share.

func (a *agent) replicateGolden(ctx context.Context, spec replicateSpec) error {
	src := strings.TrimSpace(spec.SourcePath)
	dst := strings.TrimSpace(spec.TargetPath)
	if src == "" || dst == "" {
		return fmt.Errorf("replicate: source and target paths are required")
	}
	if hasPathMetachars(src) || hasPathMetachars(dst) {
		return fmt.Errorf("replicate: path contains invalid characters")
	}
	if !isVhdxPath(src) {
		return fmt.Errorf("replicate: source must be a flat .vhd(x) file")
	}
	if !isLocalVhdxPath(dst) {
		return fmt.Errorf("replicate: target must be a LOCAL .vhd(x) drive path (not a UNC)")
	}

	// robocopy operates on directories + a file filter; Split-Path derives them on the node.
	// /Z restartable, /J unbuffered (large-file friendly), bounded retries. robocopy exit
	// codes 0-7 = success, >=8 = failure — a native exit code is NOT a PS terminating error,
	// so we check $LASTEXITCODE explicitly. If source/target filenames differ, rename after.
	script := fmt.Sprintf(`$src = '%s'
$dst = '%s'
$srcDir = Split-Path -Parent $src
$srcFile = Split-Path -Leaf $src
$dstDir = Split-Path -Parent $dst
if (-not (Test-Path -LiteralPath $src)) { throw "source not found: $src" }
New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
$eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
robocopy $srcDir $dstDir $srcFile /Z /J /R:2 /W:5 /NP /NJH /NJS /NFL /NDL | Out-Null
$code = $LASTEXITCODE
$ErrorActionPreference = $eap
if ($code -ge 8) { throw "robocopy failed (exit $code)" }
$copied = Join-Path $dstDir $srcFile
if ($copied -ne $dst) { Move-Item -LiteralPath $copied -Destination $dst -Force }
if (-not (Test-Path -LiteralPath $dst)) { throw "copy reported success but target is missing: $dst" }
`, psEscape(src), psEscape(dst))

	// Off-node: ship to a live target-cluster node where the CSV is mounted (and the source
	// share is reachable). On-node / standalone: run locally.
	if a.remoteExec {
		wrapped, werr := a.wrapRemoteAuto(ctx, script)
		if werr != nil {
			return werr
		}
		script = wrapped
	}
	_, err := psExec(ctx, script, ReplicateTimeoutSecs)
	return err
}

// isVhdxPath reports whether p ends in a FLAT .vhd/.vhdx (never a .avhdx checkpoint).
func isVhdxPath(p string) bool {
	l := strings.ToLower(strings.TrimSpace(p))
	if strings.HasSuffix(l, ".avhdx") {
		return false
	}
	return strings.HasSuffix(l, ".vhdx") || strings.HasSuffix(l, ".vhd")
}

// isLocalVhdxPath reports whether p is a LOCAL drive-letter .vhd(x) path (e.g. C:\...\x.vhdx),
// rejecting UNC. The clone boots from this parent, so it must never be a network path.
func isLocalVhdxPath(p string) bool {
	t := strings.TrimSpace(p)
	if strings.HasPrefix(t, `\\`) || strings.HasPrefix(t, "//") {
		return false
	}
	if len(t) < 3 || t[1] != ':' || (t[2] != '\\' && t[2] != '/') {
		return false
	}
	return isVhdxPath(t)
}

// hasPathMetachars rejects characters that could break out of the single-quoted PS string
// or inject a second command. psEscape already doubles single quotes; this bars the rest.
func hasPathMetachars(p string) bool {
	return strings.ContainsAny(p, "\r\n\"`;|&<>")
}
