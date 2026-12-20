package main

// JSON tags use camelCase to match the C# agent output exactly — no frontend changes needed.

// ──────────────────────────── Host ────────────────────────────

type HostInfo struct {
	Hostname          string  `json:"hostname"`
	HyperVEnabled     bool    `json:"hyperVEnabled"`
	CpuUsagePercent   float64 `json:"cpuUsagePercent"`
	TotalMemoryMB     int64   `json:"totalMemoryMB"`
	AvailableMemoryMB int64   `json:"availableMemoryMB"`
	TotalDiskGB       int64   `json:"totalDiskGB"`
	FreeDiskGB        int64   `json:"freeDiskGB"`
	VmCount           int     `json:"vmCount"`
	Timestamp         string  `json:"timestamp"`
}

// ──────────────────────────── VMs ────────────────────────────

type VmInfo struct {
	Id        string  `json:"id"`
	Name      string  `json:"name"`
	State     string  `json:"state"`
	CpuCount  int     `json:"cpuCount"`
	MemoryMB  int64   `json:"memoryMB"`
	IpAddress *string `json:"ipAddress"`
	Uptime    *string `json:"uptime"`
	CreatedAt *string `json:"createdAt"`
	Notes     *string `json:"notes"`
}

type CreateVmRequest struct {
	TemplateId string `json:"templateId"`
	Name       string `json:"name"`
	MemoryMB   int    `json:"memoryMB"`
	CpuCount   int    `json:"cpuCount"`
}

// CreateDesktopRequest spawns a pooled VDI desktop: a differencing clone off a
// read-only golden parent, personalized in-place (offline reg rename), optionally
// domain-joined offline (djoin) + VLAN-tagged, then started. GoldenPath comes
// from vdi_golden_images.base_vhdx_path (a FLAT .vhdx, never a checkpoint).
// Name is the unique computer + VM name.
//
// Domain/MachineOu drive offline domain join: when Domain is set, the agent
// (running as a service account with "Create Computer Objects" rights on the OU)
// runs `djoin /provision` + injects the blob into the clone — so it boots already
// joined, in the right OU, with the matching GPOs. Empty Domain = workgroup.
// VlanId tags the NIC's access VLAN (0 = untagged).
type CreateDesktopRequest struct {
	GoldenPath string `json:"goldenPath"`
	Name       string `json:"name"`
	MemoryMB   int    `json:"memoryMB"`
	CpuCount   int    `json:"cpuCount"`
	Domain     string `json:"domain"`
	MachineOu  string `json:"machineOu"`
	VlanId     int    `json:"vlanId"`
}

// ──────────────────────────── Templates ────────────────────────────

type TemplateInfo struct {
	Id              string  `json:"id"`
	Name            string  `json:"name"`
	DiskSizeGB      int64   `json:"diskSizeGB"`
	OperatingSystem *string `json:"operatingSystem"`
	CreatedAt       *string `json:"createdAt"`
}

type CreateTemplateRequest struct {
	SourceVmId string `json:"sourceVmId"`
	Name       string `json:"name"`
}

// ──────────────────────────── Snapshots ────────────────────────────

type SnapshotInfo struct {
	Id          string  `json:"id"`
	Name        string  `json:"name"`
	Description *string `json:"description"`
	CreatedAt   string  `json:"createdAt"`
	ParentVmId  string  `json:"parentVmId"`
}

type CreateSnapshotRequest struct {
	Name        string  `json:"name"`
	Description *string `json:"description"`
}

// ──────────────────────────── RDP ────────────────────────────

type RdpInfo struct {
	VmId      string  `json:"vmId"`
	VmName    string  `json:"vmName"`
	IpAddress *string `json:"ipAddress"`
	Port      int     `json:"port"`
	// Node is the cluster node that currently owns the VM (its own hostname in
	// standalone mode). Useful for debugging "wrong IP after a live-migration".
	Node *string `json:"node"`
}

// EnsureRunningResult is the ensure-running reply. It is rdp-info-shaped on purpose
// (the relay reuses the same decoder), plus Powered: whether THIS call actually
// started a stopped desktop, and State: the post-action power state.
type EnsureRunningResult struct {
	VmId      string  `json:"vmId"`
	VmName    string  `json:"vmName"`
	IpAddress *string `json:"ipAddress"`
	Port      int     `json:"port"`
	Node      *string `json:"node"`
	State     string  `json:"state"`
	Powered   bool    `json:"powered"`
}

// ──────────────────────────── PowerShell intermediate structs ────────────────────────────
// These map the ConvertTo-Json output from PS scripts before we reshape into API models.

type psHostInfo struct {
	CpuPercent  float64 `json:"CpuPercent"`
	TotalMemMB  int64   `json:"TotalMemMB"`
	FreeMemMB   int64   `json:"FreeMemMB"`
	TotalDiskGB int64   `json:"TotalDiskGB"`
	FreeDiskGB  int64   `json:"FreeDiskGB"`
	HyperVOn    bool    `json:"HyperVOn"`
	VmCount     int     `json:"VmCount"`
}

type psVmInfo struct {
	Id             string  `json:"Id"`
	Name           string  `json:"Name"`
	State          int     `json:"State"`
	ProcessorCount int     `json:"ProcessorCount"`
	MemoryStartup  int64   `json:"MemoryStartup"`
	Uptime         *string `json:"Uptime"`
	CreationTime   *string `json:"CreationTime"`
}

type psTemplateInfo struct {
	Id         string  `json:"Id"`
	Name       string  `json:"Name"`
	DiskSizeGB float64 `json:"DiskSizeGB"`
	CreatedAt  *string `json:"CreatedAt"`
}

type psSnapshotInfo struct {
	Id         string `json:"Id"`
	Name       string `json:"Name"`
	CreatedAt  string `json:"CreatedAt"`
	ParentVmId string `json:"ParentVmId"`
}

type psRdpInfo struct {
	VmId   string  `json:"VmId"`
	VmName string  `json:"VmName"`
	Node   *string `json:"Node"`
	Ip     *string `json:"Ip"`
}

type psPowerState struct {
	State   int  `json:"State"`
	Powered bool `json:"Powered"`
}

// Hyper-V VM state enum → string (matches .NET System.Management.Automation)
var vmStateNames = map[int]string{
	1:  "Other",
	2:  "Running",
	3:  "Off",
	6:  "Saved",
	9:  "Paused",
	10: "Starting",
	11: "Snapshotting",
	32768: "Saving",
	32769: "Stopping",
	32770: "Pausing",
	32771: "Resuming",
}

func vmStateName(state int) string {
	if name, ok := vmStateNames[state]; ok {
		return name
	}
	return "Unknown"
}
