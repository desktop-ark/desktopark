package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"
)

// ──────────────────────────── Health ────────────────────────────

func (a *agent) handleHealth(w http.ResponseWriter, r *http.Request) {
	hostname, _ := os.Hostname()

	script := `
$os = Get-CimInstance Win32_OperatingSystem
$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object -First 1
$hyperv = [bool](Get-Service vmms -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Running' })
$vmCount = (Get-VM).Count

[PSCustomObject]@{
    CpuPercent   = [math]::Round($cpu, 1)
    TotalMemMB   = [math]::Round($os.TotalVisibleMemorySize / 1024)
    FreeMemMB    = [math]::Round($os.FreePhysicalMemory / 1024)
    TotalDiskGB  = [math]::Round($disk.Size / 1GB)
    FreeDiskGB   = [math]::Round($disk.FreeSpace / 1GB)
    HyperVOn     = $hyperv
    VmCount      = $vmCount
} | ConvertTo-Json -Depth 5 -Compress
`
	info, err := psQuery[psHostInfo](r.Context(), script)
	if err != nil {
		logLine("error", "[API CALL] GET /api/health failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	resp := HostInfo{
		Hostname:          hostname,
		HyperVEnabled:     info.HyperVOn,
		CpuUsagePercent:   info.CpuPercent,
		TotalMemoryMB:     info.TotalMemMB,
		AvailableMemoryMB: info.FreeMemMB,
		TotalDiskGB:       info.TotalDiskGB,
		FreeDiskGB:        info.FreeDiskGB,
		VmCount:           info.VmCount,
		Timestamp:         time.Now().UTC().Format(time.RFC3339),
	}
	logLine("info", "[API CALL] GET /api/health", map[string]any{"host": hostname, "vmCount": info.VmCount})
	writeJSON(w, http.StatusOK, resp)
}

// ──────────────────────────── Templates ────────────────────────────

func (a *agent) handleListTemplates(w http.ResponseWriter, r *http.Request) {
	script := fmt.Sprintf(`
$path = '%s'
if (Test-Path $path) {
    Get-ChildItem -LiteralPath $path -Directory | ForEach-Object {
        $vhd = Get-ChildItem -LiteralPath $_.FullName -Filter *.vhdx -Recurse | Select-Object -First 1
        [PSCustomObject]@{
            Id         = $_.Name
            Name       = $_.Name
            DiskSizeGB = if ($vhd) { [math]::Round($vhd.Length / 1GB, 1) } else { 0 }
            CreatedAt  = $_.CreationTimeUtc.ToString('o')
        }
    }
} | ConvertTo-Json -Depth 5 -Compress
`, psEscape(a.templateBasePath))

	results, err := psQueryList[psTemplateInfo](r.Context(), script)
	if err != nil {
		logLine("error", "[API CALL] GET /api/templates failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	templates := make([]TemplateInfo, 0, len(results))
	for _, t := range results {
		templates = append(templates, TemplateInfo{
			Id:         t.Id,
			Name:       t.Name,
			DiskSizeGB: int64(t.DiskSizeGB),
			CreatedAt:  t.CreatedAt,
		})
	}

	logLine("info", "[API CALL] GET /api/templates", map[string]any{"count": len(templates)})
	writeJSON(w, http.StatusOK, templates)
}

func (a *agent) handleCreateTemplate(w http.ResponseWriter, r *http.Request) {
	var req CreateTemplateRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request body"})
		return
	}
	if err := validateCreateTemplate(req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	// Check template count limit
	countScript := fmt.Sprintf(`
$path = '%s'
if (Test-Path $path) { (Get-ChildItem -LiteralPath $path -Directory).Count } else { 0 }
`, psEscape(a.templateBasePath))
	// Inline count check to avoid N+1 (don't call ListTemplates)
	countRaw, err := psExec(r.Context(), countScript, PSQueryTimeout)
	if err != nil {
		logLine("error", "[API CALL] POST /api/templates count check failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}
	var count int
	fmt.Sscanf(countRaw, "%d", &count)
	if count >= MaxTemplates {
		logLine("warn", "[API CALL] POST /api/templates rejected — limit reached", map[string]any{"current": count, "max": MaxTemplates})
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("Maximum of %d templates reached", MaxTemplates)})
		return
	}

	script := fmt.Sprintf(`
$vm = Get-VM -Id '%s'
if (-not $vm) { throw 'Source VM not found' }
if ($vm.State -ne 'Off') { throw 'VM must be stopped before creating template' }

Export-VM -VM $vm -LiteralPath '%s'
Rename-Item -LiteralPath (Join-Path '%s' $vm.Name) -NewName '%s'
`, psEscape(req.SourceVmId), psEscape(a.templateBasePath), psEscape(a.templateBasePath), psEscape(req.Name))

	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", "[API CALL] POST /api/templates failed", map[string]any{"error": err.Error(), "name": req.Name})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	now := time.Now().UTC().Format(time.RFC3339)
	resp := TemplateInfo{
		Id:        req.Name,
		Name:      req.Name,
		CreatedAt: &now,
	}
	logLine("info", "[API CALL] POST /api/templates", map[string]any{"name": req.Name, "sourceVmId": req.SourceVmId})
	writeJSON(w, http.StatusCreated, resp)
}

// ──────────────────────────── VMs ────────────────────────────

func (a *agent) handleListVms(w http.ResponseWriter, r *http.Request) {
	script := `
Get-VM | ForEach-Object {
    [PSCustomObject]@{
        Id             = $_.Id.ToString()
        Name           = $_.Name
        State          = [int]$_.State
        ProcessorCount = $_.ProcessorCount
        MemoryStartup  = $_.MemoryStartup
        Uptime         = $_.Uptime.ToString()
        CreationTime   = $_.CreationTime.ToUniversalTime().ToString('o')
    }
} | ConvertTo-Json -Depth 5 -Compress
`
	results, err := psQueryList[psVmInfo](r.Context(), script)
	if err != nil {
		logLine("error", "[API CALL] GET /api/vms failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	vms := mapVmList(results)
	logLine("info", "[API CALL] GET /api/vms", map[string]any{"count": len(vms)})
	writeJSON(w, http.StatusOK, vms)
}

func (a *agent) handleGetVm(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	script := fmt.Sprintf(`
$vm = Get-VM -Id '%s'
if (-not $vm) { throw 'VM not found' }
[PSCustomObject]@{
    Id             = $vm.Id.ToString()
    Name           = $vm.Name
    State          = [int]$vm.State
    ProcessorCount = $vm.ProcessorCount
    MemoryStartup  = $vm.MemoryStartup
    Uptime         = $vm.Uptime.ToString()
    CreationTime   = $vm.CreationTime.ToUniversalTime().ToString('o')
} | ConvertTo-Json -Depth 5 -Compress
`, psEscape(id))

	result, err := psQuery[psVmInfo](r.Context(), script)
	if err != nil {
		logLine("error", "[API CALL] GET /api/vms/"+id+" failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "VM not found"})
		return
	}

	vm := mapVm(result)
	logLine("info", "[API CALL] GET /api/vms/"+id, map[string]any{"found": true})
	writeJSON(w, http.StatusOK, vm)
}

func (a *agent) handleCreateVm(w http.ResponseWriter, r *http.Request) {
	var req CreateVmRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request body"})
		return
	}
	// Apply defaults matching C# model
	if req.MemoryMB == 0 {
		req.MemoryMB = 4096
	}
	if req.CpuCount == 0 {
		req.CpuCount = 2
	}
	if err := validateCreateVm(req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	// No per-host VM cap here — capacity is a control-plane decision
	// (hyperv_hosts.max_vms, set in the UI) enforced by the reconciler's placement.

	// Find template VHDX and create VM in one PS block
	memBytes := int64(req.MemoryMB) * 1024 * 1024
	script := fmt.Sprintf(`
$templateDir = '%s'
if (-not (Test-Path $templateDir)) { throw 'Template not found' }

$templateVhdx = Get-ChildItem -LiteralPath $templateDir -Filter *.vhdx -Recurse | Select-Object -First 1
if (-not $templateVhdx) { throw 'No VHDX found in template' }

$newVhdPath = '%s'
Copy-Item -LiteralPath $templateVhdx.FullName -Destination $newVhdPath

$vm = New-VM -Name '%s' -MemoryStartupBytes %d -VHDPath $newVhdPath -SwitchName '%s' -Generation 2
Set-VM -VM $vm -ProcessorCount %d -AutomaticStartAction Nothing

# Return created VM info
[PSCustomObject]@{
    Id             = $vm.Id.ToString()
    Name           = $vm.Name
    State          = [int]$vm.State
    ProcessorCount = $vm.ProcessorCount
    MemoryStartup  = $vm.MemoryStartup
    Uptime         = $vm.Uptime.ToString()
    CreationTime   = $vm.CreationTime.ToUniversalTime().ToString('o')
} | ConvertTo-Json -Depth 5 -Compress
`,
		psEscape(fmt.Sprintf("%s\\%s", a.templateBasePath, req.TemplateId)),
		psEscape(fmt.Sprintf("%s\\%s.vhdx", a.vhdBasePath, req.Name)),
		psEscape(req.Name),
		memBytes,
		psEscape(a.defaultSwitch),
		req.CpuCount,
	)

	result, err := psMutate[psVmInfo](r.Context(), script)
	if err != nil {
		logLine("error", "[API CALL] POST /api/vms failed", map[string]any{"error": err.Error(), "name": req.Name})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	vm := mapVm(result)
	logLine("info", "[API CALL] POST /api/vms", map[string]any{"name": req.Name, "template": req.TemplateId})
	writeJSON(w, http.StatusCreated, vm)
}

// handleDeleteVm HARD-deletes a VM and reclaims its resources: Stop-VM, Remove-VM,
// delete the attached child disk(s), and remove the AD computer account. Safe for
// pooled desktops because their data lives outside the clone (FSLogix + shared
// drives). The actor is logged so the control plane can write its cheap audit row.
func (a *agent) handleDeleteVm(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	name, diskCount, err := a.hardDeleteVm(r.Context(), id)
	if err != nil {
		logLine("error", "[API CALL] DELETE /api/vms/"+id+" failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	logLine("info", "[API CALL] DELETE /api/vms/"+id, map[string]any{"name": name, "disksRemoved": diskCount, "actor": actorOf(r)})
	writeJSON(w, http.StatusOK, map[string]any{"message": "VM deleted", "name": name, "disksRemoved": diskCount})
}

func (a *agent) handleStartVm(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	script := fmt.Sprintf(`Start-VM -Id '%s'`, psEscape(id))
	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/start failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	logLine("info", "[API CALL] POST /api/vms/"+id+"/start", nil)
	writeJSON(w, http.StatusOK, map[string]string{"message": "VM started"})
}

func (a *agent) handleStopVm(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	script := fmt.Sprintf(`Stop-VM -Id '%s'`, psEscape(id))
	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/stop failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	logLine("info", "[API CALL] POST /api/vms/"+id+"/stop", nil)
	writeJSON(w, http.StatusOK, map[string]string{"message": "VM stop initiated"})
}

func (a *agent) handleForceStopVm(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	script := fmt.Sprintf(`Stop-VM -Id '%s' -Force -TurnOff`, psEscape(id))
	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/force-stop failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	logLine("info", "[API CALL] POST /api/vms/"+id+"/force-stop", nil)
	writeJSON(w, http.StatusOK, map[string]string{"message": "VM force stopped"})
}

// ──────────────────────────── Snapshots ────────────────────────────

func (a *agent) handleListSnapshots(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	script := fmt.Sprintf(`
Get-VMSnapshot -VMId '%s' | ForEach-Object {
    [PSCustomObject]@{
        Id         = $_.Id.ToString()
        Name       = $_.Name
        CreatedAt  = $_.CreationTime.ToUniversalTime().ToString('o')
        ParentVmId = $_.VMId.ToString()
    }
} | ConvertTo-Json -Depth 5 -Compress
`, psEscape(id))

	results, err := psQueryList[psSnapshotInfo](r.Context(), script)
	if err != nil {
		logLine("error", "[API CALL] GET /api/vms/"+id+"/snapshots failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	snapshots := make([]SnapshotInfo, 0, len(results))
	for _, s := range results {
		snapshots = append(snapshots, SnapshotInfo{
			Id:         s.Id,
			Name:       s.Name,
			CreatedAt:  s.CreatedAt,
			ParentVmId: s.ParentVmId,
		})
	}

	logLine("info", "[API CALL] GET /api/vms/"+id+"/snapshots", map[string]any{"count": len(snapshots)})
	writeJSON(w, http.StatusOK, snapshots)
}

func (a *agent) handleCreateSnapshot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	var req CreateSnapshotRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request body"})
		return
	}
	if err := validateCreateSnapshot(req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	// Check snapshot count limit inline
	countScript := fmt.Sprintf(`(Get-VMSnapshot -VMId '%s').Count`, psEscape(id))
	countRaw, err := psExec(r.Context(), countScript, PSQueryTimeout)
	if err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/snapshots count check failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}
	var count int
	fmt.Sscanf(countRaw, "%d", &count)
	if count >= MaxSnapshotsPerVm {
		logLine("warn", "[API CALL] POST /api/vms/"+id+"/snapshots rejected — limit reached", map[string]any{"current": count, "max": MaxSnapshotsPerVm})
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("Maximum of %d snapshots per VM reached", MaxSnapshotsPerVm)})
		return
	}

	script := fmt.Sprintf(`Checkpoint-VM -Id '%s' -SnapshotName '%s'`, psEscape(id), psEscape(req.Name))
	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", "[API CALL] POST /api/vms/"+id+"/snapshots failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	now := time.Now().UTC().Format(time.RFC3339)
	resp := SnapshotInfo{
		Id:          "pending", // actual ID assigned by Hyper-V, client should re-fetch
		Name:        req.Name,
		Description: req.Description,
		CreatedAt:   now,
		ParentVmId:  id,
	}
	logLine("info", "[API CALL] POST /api/vms/"+id+"/snapshots", map[string]any{"name": req.Name})
	writeJSON(w, http.StatusCreated, resp)
}

func (a *agent) handleRevertSnapshot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	snapshotId := r.PathValue("snapshotId")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := validateGuid(snapshotId); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid snapshot ID format"})
		return
	}

	script := fmt.Sprintf(`
$snap = Get-VMSnapshot -VMId '%s' | Where-Object { $_.Id.ToString() -eq '%s' }
if (-not $snap) { throw 'Snapshot not found' }
Restore-VMSnapshot -VMSnapshot $snap -Confirm:$false
`, psEscape(id), psEscape(snapshotId))

	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", fmt.Sprintf("[API CALL] POST /api/vms/%s/snapshots/%s/revert failed", id, snapshotId), map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	logLine("info", fmt.Sprintf("[API CALL] POST /api/vms/%s/snapshots/%s/revert", id, snapshotId), nil)
	writeJSON(w, http.StatusOK, map[string]string{"message": "Snapshot reverted"})
}

func (a *agent) handleDeleteSnapshot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	snapshotId := r.PathValue("snapshotId")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := validateGuid(snapshotId); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid snapshot ID format"})
		return
	}

	script := fmt.Sprintf(`
$snap = Get-VMSnapshot -VMId '%s' | Where-Object { $_.Id.ToString() -eq '%s' }
if (-not $snap) { throw 'Snapshot not found' }
Remove-VMSnapshot -VMSnapshot $snap -Confirm:$false
`, psEscape(id), psEscape(snapshotId))

	if err := psMutateVoid(r.Context(), script); err != nil {
		logLine("error", fmt.Sprintf("[API CALL] DELETE /api/vms/%s/snapshots/%s failed", id, snapshotId), map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	logLine("info", fmt.Sprintf("[API CALL] DELETE /api/vms/%s/snapshots/%s", id, snapshotId), nil)
	writeJSON(w, http.StatusOK, map[string]string{"message": "Snapshot deleted"})
}

// ──────────────────────────── RDP ────────────────────────────

func (a *agent) handleRdpInfo(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := validateGuid(id); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	result, err := psQuery[psRdpInfo](r.Context(), a.rdpInfoScript(id))
	if err != nil {
		logLine("error", "[API CALL] GET /api/vms/"+id+"/rdp-info failed", map[string]any{"error": err.Error()})
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal server error"})
		return
	}

	ipStr := "N/A"
	if result.Ip != nil {
		ipStr = *result.Ip
	}
	nodeStr := "local"
	if result.Node != nil {
		nodeStr = *result.Node
	}
	resp := RdpInfo{
		VmId:      result.VmId,
		VmName:    result.VmName,
		IpAddress: result.Ip,
		Node:      result.Node,
		Port:      3389,
	}
	logLine("info", "[API CALL] GET /api/vms/"+id+"/rdp-info", map[string]any{"ip": ipStr, "node": nodeStr, "cluster": a.clusterEnabled})
	writeJSON(w, http.StatusOK, resp)
}

// rdpInfoScript builds the PowerShell that resolves a VM's LIVE primary IPv4
// from its (DHCP-assigned, mutable) network adapter — never a cached value.
//
// Standalone mode: the agent runs on the Hyper-V host itself, so Get-VM is local.
//
// Cluster mode: a VM can live on ANY node and live-migrate between them (the same
// reason its DHCP IP drifts). We enumerate the up nodes once, then let a single
// `Get-VM -ComputerName <nodes> -Id` fan out to whichever node currently owns the
// VM — one cmdlet invocation, NOT a per-node loop in our code. The live IP is read
// from the owning node through the pipeline, which carries the node context.
func (a *agent) rdpInfoScript(guid string) string {
	g := psEscape(guid)

	if !a.clusterEnabled {
		return fmt.Sprintf(`
$vm = Get-VM -Id '%s'
if (-not $vm) { throw 'VM not found' }
$ip = ($vm | Get-VMNetworkAdapter | Select-Object -ExpandProperty IPAddresses | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' -and $_ -notmatch '^169\.254\.' }) | Select-Object -First 1
[PSCustomObject]@{
    VmId   = $vm.Id.ToString()
    VmName = $vm.Name
    Node   = $env:COMPUTERNAME
    Ip     = $ip
} | ConvertTo-Json -Depth 5 -Compress
`, g)
	}

	// Cluster: resolve the live IP ON the node that owns the VM via Invoke-Command (Get-VM +
	// Get-VMNetworkAdapter local to that node) — not DCOM Get-VM -ComputerName from the agent.
	return a.clusterVmInvoke(guid, `$ip = ($vm | Get-VMNetworkAdapter | Select-Object -ExpandProperty IPAddresses | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' -and $_ -notmatch '^169\.254\.' }) | Select-Object -First 1
$out = [PSCustomObject]@{ VmId = $vm.Id.ToString(); VmName = $vm.Name; Node = $env:COMPUTERNAME; Ip = $ip }`)
}

// liveIp resolves a VM's current primary IPv4 by GUID (empty string if none yet).
// The worker uses it to wait for a freshly-cloned desktop to boot + grab DHCP
// before marking it available. Identity in, live address out — nothing stored.
func (a *agent) liveIp(ctx context.Context, guid string) (string, error) {
	result, err := psQuery[psRdpInfo](ctx, a.rdpInfoScript(guid))
	if err != nil {
		return "", err
	}
	if result.Ip != nil {
		return *result.Ip, nil
	}
	return "", nil
}

// ──────────────────────────── Helpers ────────────────────────────

func mapVmList(results []psVmInfo) []VmInfo {
	vms := make([]VmInfo, 0, len(results))
	for _, r := range results {
		vms = append(vms, mapVm(r))
	}
	return vms
}

func mapVm(r psVmInfo) VmInfo {
	vm := VmInfo{
		Id:       r.Id,
		Name:     r.Name,
		State:    vmStateName(r.State),
		CpuCount: r.ProcessorCount,
		MemoryMB: r.MemoryStartup / (1024 * 1024),
		Uptime:   r.Uptime,
	}
	if r.CreationTime != nil {
		vm.CreatedAt = r.CreationTime
	}
	return vm
}

// actorOf extracts the acting admin's identity from the X-Actor header the control
// plane is expected to set, for the audit trail. Falls back to "unknown" (the API
// key authenticates the agent-to-agent channel, not the human behind the request).
func actorOf(r *http.Request) string {
	if a := strings.TrimSpace(r.Header.Get("X-Actor")); a != "" {
		if len(a) > 128 {
			a = a[:128]
		}
		return a
	}
	return "unknown"
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// contextWithShutdown merges request context with global shutdown, so in-flight
// handlers can detect server shutdown.
func contextWithShutdown(r *http.Request, shutdown context.Context) context.Context {
	ctx, cancel := context.WithCancel(r.Context())
	go func() {
		select {
		case <-shutdown.Done():
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx
}
