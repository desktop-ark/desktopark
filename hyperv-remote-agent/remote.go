package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"strings"
)

// ──────────────────────────── Remote (off-node) execution ────────────────────────────
//
// In remoteExec mode the agent runs OFF the cluster (a management Windows Server, RAS
// style) instead of on a node. Reads already fan out via -Cluster / -ComputerName, but
// the WRITE path (differencing clone, offline VHD mount + reg edit, VM create) MUST run
// where the CSV is mounted — i.e. ON a node. wrapRemote ships the host-side script to the
// configured seed node via Invoke-Command; the node runs it locally and the JSON result
// streams back. Domain join is SPLIT (see djoinProvision): the DC-contacting /provision
// runs locally on the agent (single hop, no WinRM double-hop), and only the offline
// /requestODJ injection runs on the node.
//
// Auth: if AGENT_NODE_ADMIN_USER/PASS are set, Invoke-Command runs with an explicit
// -Credential (built in the child powershell from $env:); otherwise it uses the agent's
// own service-account identity (integrated Kerberos). Either way the CLONE runs entirely
// LOCAL to the seed node (no -ComputerName fan-out inside), so there is no second hop and
// CredSSP is never needed.
//
// Agent-box prerequisites for remote mode: reach the seed node over WinRM; the identity
// (service account or -Credential) is a local admin on the nodes; "Create Computer
// Objects" on the target OU for djoin /provision (which runs on the agent box); DC line
// of sight from the agent box.

// wrapRemote wraps a host-side script so it executes ON the seed node via Invoke-Command.
// The inner script ships base64-encoded (UTF-8) and is decoded on the host, so it stays
// byte-for-byte literal; [ScriptBlock]::Create turns it into a block Invoke-Command
// serializes to the node. Base64 rather than a single-quoted here-string: a here-string
// ENDS at any line starting with a quote char + @ (curly quotes included), so a value with
// an embedded newline could close it early and inject host-side code. The base64 alphabet
// has no quotes, newlines or $ — nothing in the inner can escape. EAP=Stop is set INSIDE
// so the inner keeps its fail-fast semantics
// (psExec/psMutate only set it on the OUTER, local wrapper). The inner emits its result as a
// JSON STRING, which returns undecorated over remoting → parses exactly as the local path.
//
// NOTE: the inner's `[Console]::Error.WriteLine('STAGE ...')` markers write to the node's
// console and do NOT stream back, so remote runs lose the stage trail (the final
// {cloneError} JSON still returns). Acceptable for now.
func (a *agent) wrapRemote(node, inner string) string {
	credSetup, credArg := "", ""
	if a.nodeCredsConfigured {
		// Password is read from the child powershell's env ($env:), which inherits the
		// service's scoped Environment — so the secret never touches argv or Go memory.
		credSetup = `$__sec = ConvertTo-SecureString $env:AGENT_NODE_ADMIN_PASS -AsPlainText -Force
$__cred = New-Object System.Management.Automation.PSCredential($env:AGENT_NODE_ADMIN_USER, $__sec)
`
		credArg = " -Credential $__cred"
	}
	encoded := base64.StdEncoding.EncodeToString([]byte("$ErrorActionPreference = 'Stop'\n" + inner + "\n"))
	return fmt.Sprintf(`$__node = '%s'
%sInvoke-Command -ComputerName $__node%s -ScriptBlock ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('%s'))))`,
		psEscape(node), credSetup, credArg, encoded)
}

// resolveWriteNode picks a currently-Up cluster node to ship an off-node write to. This
// REPLACES the old single hardcoded seed node (a write-path SPOF: if that one node went
// down, the whole cluster's clones/deletes failed even though other nodes were healthy).
//
// Which node runs a write doesn't matter — the clone lands on shared CSV and becomes an HA
// cluster role reachable from any node — so any Up node works. We PREFER the configured
// seed when it's still Up (stable + byte-for-byte the old behavior), and fall back to any
// other Up node when it isn't, so a single node loss no longer blocks the write path.
// Resolved FRESH per call (a Get-ClusterNode is cheap next to the write it precedes), so it
// always reflects live cluster state and a node that just died is skipped on the next try.
//
// Runs FROM the agent host via -Cluster (single hop, where the FailoverClustering module +
// Kerberos work — same local path gatherSnapshot uses), NOT shipped to a node.
func (a *agent) resolveWriteNode(ctx context.Context) (string, error) {
	clusterArg := ""
	if a.clusterName != "" {
		clusterArg = fmt.Sprintf(" -Cluster '%s'", psEscape(a.clusterName))
	}
	script := fmt.Sprintf(`@(Get-ClusterNode%s -ErrorAction Stop | Where-Object { $_.State -eq 'Up' } | Select-Object -ExpandProperty Name) | ConvertTo-Json -Compress`, clusterArg)
	nodes, err := psQueryList[string](ctx, script)
	if err != nil {
		return "", fmt.Errorf("resolve write node: enumerate Up cluster nodes: %w", err)
	}
	if len(nodes) == 0 {
		return "", fmt.Errorf("resolve write node: no Up cluster nodes found for %q", a.clusterName)
	}
	// Prefer the configured seed when it's Up (optional hint now — omit it and any Up node
	// is used); otherwise take the first Up node so a single node down never blocks writes.
	if a.clusterSeedNode != "" {
		for _, n := range nodes {
			if strings.EqualFold(n, a.clusterSeedNode) {
				return a.clusterSeedNode, nil
			}
		}
	}
	return nodes[0], nil
}

// wrapRemoteAuto resolves a live write node and wraps the script for it — the dynamic
// replacement for `wrapRemote(a.clusterSeedNode, ...)` at the off-node write call sites.
func (a *agent) wrapRemoteAuto(ctx context.Context, inner string) (string, error) {
	node, err := a.resolveWriteNode(ctx)
	if err != nil {
		return "", err
	}
	return a.wrapRemote(node, inner), nil
}

// djoinProvision runs `djoin /provision` LOCALLY on the agent (as its service account,
// which holds "Create Computer Objects" on the OU) → a single hop to the DC, NO WinRM
// double-hop. Returns the base64 of the provisioning blob; the caller injects it into the
// clone script for an OFFLINE /requestODJ on the node. The blob is a machine-account
// secret: it lives only in a temp file (deleted immediately) and, base64'd, in the
// transient script text sent over the (WinRM-encrypted) channel.
func (a *agent) djoinProvision(ctx context.Context, domain, name, ou string) (string, error) {
	ouLine := ""
	if ou != "" {
		ouLine = fmt.Sprintf("  $prov += '/machineou','%s'\n", psEscape(ou))
	}
	script := fmt.Sprintf(`$blob = [IO.Path]::GetTempFileName()
try {
  $prov = '/provision','/domain','%s','/machine','%s','/savefile',$blob,'/reuse'
%s  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out = & djoin $prov 2>&1; $code = $LASTEXITCODE; $ErrorActionPreference = $eap
  if ($code -ne 0) { throw ('djoin provision exit=' + $code + ' :: ' + ($out -join ' ')) }
  [Convert]::ToBase64String([IO.File]::ReadAllBytes($blob))
} finally { Remove-Item -LiteralPath $blob -Force -ErrorAction SilentlyContinue }`,
		psEscape(domain), psEscape(name), ouLine)
	out, err := psExec(ctx, script, PSMutationTimeout)
	if err != nil {
		return "", err
	}
	out = strings.TrimSpace(out)
	if out == "" {
		return "", fmt.Errorf("djoin provision produced no blob")
	}
	return out, nil
}
