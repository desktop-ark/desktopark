package main

// JSON tags are camelCase for the agent's OWN API (matches the Hyper-V agent + the web
// control plane). Proxmox's response structs keep Proxmox's snake_case field names.

// ──────────────────────────── Agent API: requests ────────────────────────────

// CreateDesktopRequest clones a pooled VDI desktop off a Proxmox TEMPLATE. The linked
// clone (Full=false) is the pooled-VDI default: near-instant + thin, the analogue of the
// Hyper-V differencing clone. Personalization is via cloud-init (declarative) instead of
// the Hyper-V offline reg-edit/djoin dance; only the basic fields are wired for now.
type CreateDesktopRequest struct {
	TemplateId int    `json:"templateId"`           // REQUIRED — source template VMID
	Name       string `json:"name"`                 // REQUIRED — new VM name = hostname
	NewId      int    `json:"newId,omitempty"`      // optional — target VMID; 0 → /cluster/nextid
	Node       string `json:"node,omitempty"`       // optional — source node; default = PROXMOX_NODE
	TargetNode string `json:"targetNode,omitempty"` // optional — clone onto a different node
	Storage    string `json:"storage,omitempty"`    // optional — target storage (full clone / storage move)
	Full       bool   `json:"full,omitempty"`       // false = linked clone (default), true = full copy
	Pool       string `json:"pool,omitempty"`       // optional — Proxmox resource pool to place the VM in
	Start      bool   `json:"start,omitempty"`      // start the VM after clone completes
	// cloud-init (optional). ciUser sets the provisioned account; ipConfig0 is Proxmox's
	// net0 addressing string, e.g. "ip=dhcp" or "ip=10.0.0.5/24,gw=10.0.0.1".
	CiUser    string `json:"ciUser,omitempty"`
	IpConfig0 string `json:"ipConfig0,omitempty"`
	// Pool sizing applied AFTER the clone — a linked clone otherwise inherits the TEMPLATE's
	// hardware (cores/sockets/memory). 0 = leave the template's value untouched.
	Cores    int `json:"cores,omitempty"`
	MemoryMB int `json:"memoryMb,omitempty"`
}

// ──────────────────────────── Agent API: responses ────────────────────────────

// VmInfo is the normalized VM shape the agent returns (camelCase, provider-neutral).
type VmInfo struct {
	Id     int    `json:"id"`     // VMID
	Name   string `json:"name"`
	Status string `json:"status"` // running | stopped
	Node   string `json:"node"`
	Cpus   int    `json:"cpus"`
	MaxMem int64  `json:"maxMemBytes"`
	MaxDisk int64 `json:"maxDiskBytes"`
	Uptime int64  `json:"uptimeSecs"`
	// Template is true for golden templates (excluded from the pooled desktop list).
	Template bool `json:"template"`
}

// CreateDesktopResult is returned by a successful clone.
type CreateDesktopResult struct {
	Id      int    `json:"id"`
	Name    string `json:"name"`
	Node    string `json:"node"`
	Started bool   `json:"started"`
}

// ──────────────────────────── Proxmox response shapes ────────────────────────────

// pxResourceVM is one element of /cluster/resources?type=vm.
type pxResourceVM struct {
	VMID     int    `json:"vmid"`
	Name     string `json:"name"`
	Node     string `json:"node"`
	Status   string `json:"status"` // running | stopped
	Type     string `json:"type"`   // "qemu"
	MaxCPU   int    `json:"maxcpu"`
	MaxMem   int64  `json:"maxmem"`
	MaxDisk  int64  `json:"maxdisk"`
	Uptime   int64  `json:"uptime"`
	Template int    `json:"template"` // 1 for a template, 0/absent otherwise
}

func (r pxResourceVM) toVmInfo() VmInfo {
	return VmInfo{
		Id:       r.VMID,
		Name:     r.Name,
		Status:   r.Status,
		Node:     r.Node,
		Cpus:     r.MaxCPU,
		MaxMem:   r.MaxMem,
		MaxDisk:  r.MaxDisk,
		Uptime:   r.Uptime,
		Template: r.Template == 1,
	}
}

// pxTaskStatus is the body of /nodes/{node}/tasks/{upid}/status.
type pxTaskStatus struct {
	Status     string `json:"status"`     // "running" | "stopped"
	ExitStatus string `json:"exitstatus"` // "OK" on success (only present once stopped)
	Type       string `json:"type"`
	Node       string `json:"node"`
}
