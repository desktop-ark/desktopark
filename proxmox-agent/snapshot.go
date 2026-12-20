package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"sync"
)

// ──────────────────────────── Host-health snapshot ────────────────────────────
//
// The Proxmox analogue of hyperv-remote-agent/snapshot.go. It produces the EXACT same
// wire contract (hostSnapshot → nodes[]/vms[]/volumes[]) the control plane already
// ingests at /api/internal/vdi/checkin, so the existing read path (hyperv_cluster_state
// → /api/cluster → <ClusterHealth/>) renders Proxmox host health with NO web changes.
// Field names + json tags MUST match the Hyper-V structs exactly or /web silently drops
// fields.
//
// Where Hyper-V fanned PowerShell/WinRM out per node, Proxmox exposes ONE cluster-wide
// /cluster/resources endpoint that returns nodes + VMs + storage together — so the whole
// snapshot is a single API call. No N+1, no per-node loop.

type hostSnapshot struct {
	Hostname    string       `json:"hostname"`
	CpuPercent  float64      `json:"cpuPercent"`
	TotalMemMB  int64        `json:"totalMemMB"`
	FreeMemMB   int64        `json:"freeMemMB"`
	TotalDiskGB int64        `json:"totalDiskGB"`
	FreeDiskGB  int64        `json:"freeDiskGB"`
	Nodes       []nodeInfo   `json:"nodes"`
	Vms         []snapshotVm `json:"vms"`
	Volumes     []volumeInfo `json:"volumes"`
	// VmsTruncated marked an INCOMPLETE VM list back when the gather capped it at
	// MaxListVms. The cap is GONE (a list the control plane reads as ground truth must
	// never be silently short), so this is now always false — kept only so the wire
	// contract stays stable and the server's guard keeps protecting any older agent
	// still in the field. Never set it without also making the list actually short.
	VmsTruncated bool `json:"vmsTruncated,omitempty"`
}

type nodeInfo struct {
	Name        string   `json:"name"`
	State       string   `json:"state"` // Up | Down (mapped from Proxmox online/offline)
	CpuPercent  *float64 `json:"cpuPercent"`
	TotalMemMB  *int64   `json:"totalMemMB"`
	FreeMemMB   *int64   `json:"freeMemMB"`
	TotalDiskGB *int64   `json:"totalDiskGB"`
	FreeDiskGB  *int64   `json:"freeDiskGB"`
}

type snapshotVm struct {
	VmId           string  `json:"vmId"`
	Name           string  `json:"name"`
	State          string  `json:"state"` // Running | Off | Paused (mapped from running/stopped)
	Node           string  `json:"node"`
	IpAddress      *string `json:"ipAddress"` // null for now (guest-agent IP is a per-VM call → N+1)
	MemStartupMB   int64   `json:"memStartupMB"`
	ProcessorCount int     `json:"processorCount"`
	Generation     int     `json:"generation"` // N/A on Proxmox → 0
	Version        string  `json:"version"`    // N/A on Proxmox → ""
	CreationTime   *string `json:"creationTime"`
	Os             *string `json:"os"`
	// Template is true for Proxmox templates (template:1) — golden-clone sources.
	// Provider-neutral extra field on the vms JSONB; Hyper-V just omits it.
	Template bool `json:"template,omitempty"`
}

type volumeInfo struct {
	Name    string  `json:"name"`
	Path    string  `json:"path"`
	FreeGB  float64 `json:"freeGB"`
	SizeGB  float64 `json:"sizeGB"`
	PctFree float64 `json:"pctFree"`
}

// pxResource is one row of /cluster/resources (no type filter) — a UNION across
// node/qemu/storage rows, so only the fields relevant to each `type` are populated.
type pxResource struct {
	Type     string  `json:"type"`   // node | qemu | lxc | storage | pool | sdn
	ID       string  `json:"id"`
	Node     string  `json:"node"`
	Status   string  `json:"status"` // node: online/offline · vm: running/stopped · storage: available
	CPU      float64 `json:"cpu"`    // node/vm: load fraction 0..1
	MaxCPU   int     `json:"maxcpu"`
	Mem      int64   `json:"mem"`     // used bytes
	MaxMem   int64   `json:"maxmem"`  // total bytes
	Disk     int64   `json:"disk"`    // used bytes (node root fs / storage)
	MaxDisk  int64   `json:"maxdisk"` // total bytes
	Uptime   int64   `json:"uptime"`
	VMID     int     `json:"vmid"`
	Name     string  `json:"name"`
	Template int     `json:"template"`
	Storage  string  `json:"storage"`
	Shared   int     `json:"shared"`
}

const (
	bytesPerMB = 1024 * 1024
	bytesPerGB = 1024 * 1024 * 1024
)

// vmidNodeMap returns a live VMID→node map from ONE /cluster/resources call — lets callers
// (e.g. the session prober) resolve many VMs' nodes without a resolveNode round-trip each.
func (a *agent) vmidNodeMap(ctx context.Context) (map[int]string, error) {
	res, err := a.px.clusterResources(ctx)
	if err != nil {
		return nil, err
	}
	m := make(map[int]string, len(res))
	for _, r := range res {
		if r.Type == "qemu" {
			m[r.VMID] = r.Node
		}
	}
	return m, nil
}

// clusterResources fetches EVERY resource (nodes, VMs, storage) in ONE call.
func (c *pxClient) clusterResources(ctx context.Context) ([]pxResource, error) {
	var env struct {
		Data []pxResource `json:"data"`
	}
	if err := c.do(ctx, http.MethodGet, "/cluster/resources", nil, &env); err != nil {
		return nil, err
	}
	return env.Data, nil
}

// gatherSnapshot builds the control-plane host-health snapshot from a single
// /cluster/resources call. Best-effort: an unexpected row type is skipped, never fatal.
func (a *agent) gatherSnapshot(ctx context.Context) (*hostSnapshot, error) {
	res, err := a.px.clusterResources(ctx)
	if err != nil {
		return nil, fmt.Errorf("cluster resources: %w", err)
	}

	snap := &hostSnapshot{
		Nodes:   []nodeInfo{},
		Vms:     []snapshotVm{},
		Volumes: []volumeInfo{},
	}
	sharedSeen := map[string]bool{} // dedupe shared storages (reported once per node)

	var cpuSum float64
	var cpuNodes int
	var totMemSum, freeMemSum, totDiskSum, freeDiskSum int64

	for _, r := range res {
		switch r.Type {
		case "node":
			online := r.Status == "online"
			state := "Down"
			var cpu *float64
			var totMem, freeMem, totDisk, freeDisk *int64
			if online {
				state = "Up"
				c := r.CPU * 100
				tm := r.MaxMem / bytesPerMB
				fm := (r.MaxMem - r.Mem) / bytesPerMB
				td := r.MaxDisk / bytesPerGB
				fd := (r.MaxDisk - r.Disk) / bytesPerGB
				cpu, totMem, freeMem, totDisk, freeDisk = &c, &tm, &fm, &td, &fd
				cpuSum += c
				cpuNodes++
				totMemSum += tm
				freeMemSum += fm
				totDiskSum += td
				freeDiskSum += fd
			}
			snap.Nodes = append(snap.Nodes, nodeInfo{
				Name: r.Node, State: state, CpuPercent: cpu,
				TotalMemMB: totMem, FreeMemMB: freeMem,
				TotalDiskGB: totDisk, FreeDiskGB: freeDisk,
			})

		case "qemu":
			// Deliberately UNCAPPED — see MaxListVms's removal note in limits.go. The
			// whole list comes from ONE /cluster/resources read that is already bounded
			// by MaxResponseBytes, so the only thing a count cap could add is a silent
			// short list that the control plane would read as deleted VMs.
			snap.Vms = append(snap.Vms, snapshotVm{
				VmId:           strconv.Itoa(r.VMID),
				Name:           r.Name,
				State:          mapVmState(r.Status),
				Node:           r.Node,
				MemStartupMB:   r.MaxMem / bytesPerMB,
				ProcessorCount: r.MaxCPU,
				Template:       r.Template == 1,
			})

		case "storage":
			// Shared storages appear once per node → keep the first. Local storages reuse
			// the same name across nodes but are DISTINCT disks → disambiguate by node.
			name := r.Storage
			if r.Shared == 1 {
				if sharedSeen[r.Storage] {
					continue
				}
				sharedSeen[r.Storage] = true
			} else {
				name = r.Storage + "@" + r.Node
			}
			size := float64(r.MaxDisk) / bytesPerGB
			free := float64(r.MaxDisk-r.Disk) / bytesPerGB
			pct := 0.0
			if r.MaxDisk > 0 {
				pct = float64(r.MaxDisk-r.Disk) / float64(r.MaxDisk) * 100
			}
			snap.Volumes = append(snap.Volumes, volumeInfo{
				Name: name, Path: r.Storage, FreeGB: free, SizeGB: size, PctFree: pct,
			})
		}
	}

	// Top-level fields are the single-host (standalone) shape; for a cluster the nodes[]
	// array is authoritative, but fill sane aggregates so nothing reads as garbage 0.
	if host, _ := os.Hostname(); host != "" {
		snap.Hostname = host
	}
	if cpuNodes > 0 {
		snap.CpuPercent = cpuSum / float64(cpuNodes)
	}
	snap.TotalMemMB = totMemSum
	snap.FreeMemMB = freeMemSum
	snap.TotalDiskGB = totDiskSum
	snap.FreeDiskGB = freeDiskSum

	// Fill guest IPs for running VMs (per-VM QGA fan-out, bounded — see attachGuestIPs).
	a.attachGuestIPs(ctx, snap.Vms)

	logLine("info", "snapshot gathered", map[string]any{
		"nodes": len(snap.Nodes), "vms": len(snap.Vms), "volumes": len(snap.Volumes),
	})
	return snap, nil
}

// attachGuestIPs fills ipAddress for RUNNING VMs by asking the qemu-guest-agent. Proxmox has
// NO bulk guest-IP endpoint, so this is an unavoidable per-VM fan-out — we bound it with a
// semaphore (QgaIPConcurrency) + limit it to running, non-template VMs, and it's fully
// best-effort (a VM without QGA stays IP-less), so it never fails or drags the snapshot. Each
// goroutine writes a DISTINCT slice index, so mutating vms in place is race-free.
func (a *agent) attachGuestIPs(ctx context.Context, vms []snapshotVm) {
	sem := make(chan struct{}, QgaIPConcurrency)
	var wg sync.WaitGroup
	for i := range vms {
		if vms[i].State != "Running" || vms[i].Template {
			continue
		}
		vmid, err := strconv.Atoi(vms[i].VmId)
		if err != nil {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(idx, id int, node string) {
			defer wg.Done()
			defer func() { <-sem }()
			if ip := a.px.guestPrimaryIP(ctx, node, id); ip != "" {
				vms[idx].IpAddress = &ip
			}
		}(i, vmid, vms[i].Node)
	}
	wg.Wait()
}

// gatherVmStates reports the CURRENT state of a SPECIFIC set of VMIDs (a refresh_state job,
// run right after an action touched them) — same {vmId,name,state,node} shape as the full
// snapshot's vms so the control plane patches it straight in. ONE /cluster/resources call,
// filtered to the requested ids (no N+1). A VMID the agent can no longer find is simply
// omitted, so the control plane drops it.
func (a *agent) gatherVmStates(ctx context.Context, ids []string) ([]snapshotVm, error) {
	res, err := a.px.clusterResources(ctx)
	if err != nil {
		return nil, fmt.Errorf("cluster resources: %w", err)
	}
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	out := make([]snapshotVm, 0, len(ids))
	for _, r := range res {
		if r.Type != "qemu" {
			continue
		}
		vmid := strconv.Itoa(r.VMID)
		if !want[vmid] {
			continue
		}
		out = append(out, snapshotVm{
			VmId:           vmid,
			Name:           r.Name,
			State:          mapVmState(r.Status),
			Node:           r.Node,
			MemStartupMB:   r.MaxMem / bytesPerMB,
			ProcessorCount: r.MaxCPU,
			Template:       r.Template == 1,
		})
	}
	// Post-action fast path also needs the IP so it shows in seconds (bounded to this small
	// requested set, so the fan-out is tiny — usually one VM right after a clone/power).
	a.attachGuestIPs(ctx, out)
	return out, nil
}

// mapVmState normalizes Proxmox power states to the control plane's Hyper-V vocabulary
// so the existing UI/logic renders them unchanged.
func mapVmState(s string) string {
	switch s {
	case "running":
		return "Running"
	case "stopped":
		return "Off"
	case "paused":
		return "Paused"
	default:
		return s
	}
}
